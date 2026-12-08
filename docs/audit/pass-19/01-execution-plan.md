# Pass 19 — Execution plan: X-Wing transcript + KT log values

Status: **completed (A+B+C, 2026-12-04; final sweep 2026-12-05)**.
Step 1 (`pqSignature`, commit `c082e1ab`) comes first.
Revision 2 is a review under greenfield rules: all version/schema markers are only useful for
read old **revoked** data from plan. This document replaces the work order
rough in `00-scope.md` with verified steps to current code
(real line/function name).

## Principle: one form, no migration markers

`docs/43` §43.1: one protocol version, no second read path. Application
**pre-launch no data**: no database, KT logs, vault, identity pins,
verification status, or burner links that real users have created. So:

- there is no `scheme` on the peer pin record — the first pin ever is
  pin PQ;
- there is no schema prefix on the verification fingerprint;
- no version tag on device key vault;
- no version markers on burner links — just one form;
- no parsers that "accept old forms" or backfill old accounts.

Constant that is **fixed** because it is not a second read path: `HANDSHAKE_V2_VERSION`
(`0x02`), `LINK_TAG_TRANSCRIPT_VERSION` (`'1'`), `LINK_TAG_DOMAIN`
(`nyx-link-tag-v1`), and the log value name `nyx-kt-value-v2`. Everything just has
one reader; raising the number implies another format that does not exist.

Operational consequences (not code): dev devices that have already been unlocked
the app needs to clear site data **once** (old pins/fingerprints/links
will be rejected new form). That's not a reason to add compatibility code.

## Decision summary

1. **Handshake transcript binds X-Wing identity**, not X25519:
   `responderIdentityKey` (32 B) → `responderPqIdentityKey` (1.216 B).
2. **KT log values ​​only contain PQ identities**:
   `version | keyVersion | pqIdentityKey(1216) | signingKeyV2(1952) | day(4)`.
3. Both **one atomic change**: transcript signed by initiator and
   recipient verified; Log values ​​are written by the server and compared by the client. No
   there is a green commit sequence in the middle, because the type `@nyx/shared` is used
   server + web at once (`dist/`). This single commit + ledger is a unit
   review-nya.

## Measurable impact (calculated from code, not estimates)

| Items | Before | After | Difference |
|---|---|---|---|
| Signature transcript (plain) | 4,244 B | 5,428 B | **+1,184 B** |
| Transcript (with OTPK) | 5,368 B | 6,552 B | +1,184 B |
| Wire handshake (plain / OTPK) | 5,553 / 6,673 B | **same** | **0 B** |
| KT log value | 3,238 B | 3,174 B | **−64 B** |
| Bundle v2 (after step 1) | ±14.5 KB | ±14.5 KB − 215 B | −215 B |
| Burner link | 6 parts, ±44 char longer | 4 parts | ±−44 char |

Transcript **not sent**: the recipient reconstructs it from the ciphertext
parsed (`deserializeHandshakeV2`) + its own public key. So costs
the bandwidth of this change is zero; only the CPU increases one hash over 1.2 KB.
The 8 KB padding is not touched.

## Part A — handshake transcript

### A1. `packages/shared/src/pqHandshake.ts`

- `buildHandshakeV2Transcript` input: `responderIdentityKey` →
  `responderPqIdentityKey`, `assertLength(..., XWING_PUBLIC_KEY_BYTES)`.
- Replace the import `X25519_PUBLIC_KEY_BYTES` → `XWING_PUBLIC_KEY_BYTES`.
- Function comment: the binding recipient's identity is the key that **becomes
  target `ctId`** (not other keys that don't play a role), so transcript now
  bind the key that is actually used.
- `HANDSHAKE_V2_VERSION` remains `0x02`: wire does not change shape, and does not exist
  readers of other versions.

### A2. `tools/dr-oracle/main.go`

- `handshakeV2Transcript(initiatorSigningKeyV2, responderPqIdentityKey, ...)`:
panic-check `xwingPKLen` (not `x25519PKLen`); Header comments follow.
- `buildX3DHV2Vector`: send `bobPqIDPub` as recipient identity.
- `x3dhV2Recipient`: **delete** field `IdentityKey` (X25519). It's just used
  v2 transcript and no longer plays a role.
- `runRecipient` (v1) is unchanged: vector `x3dh` (v1) is the test material
  cross-implementation ratchet, not NYX runtime path and not backup.
- Run `go vet ./...`, then `go run . -write` **and** `go run . -check`.

### A3. `web/src/workers/crypto.worker.ts`

- `x3dh_v2_initiator`: payload `theirIdentityKey` **removed**; transcript uses
  `theirPqIdentityKey`.
- `x3dh_v2_recipient` + `_regenerate`: `myIdentityKey` payload removed; transcript
  using `myPqIdentityKey.publicKey`.
- The union payload type at the top of the file (line ±633–635) is also adjusted.

### A4. `web/src/lib/crypto-worker-proxy.ts` + pemanggil

- `worker_x3dh_v2_initiator` / `_recipient` / `_recipient_regenerate`: buang
`theirIdentityKey`/`myIdentityKey` from signature and `asBuffer(...)`.
- `web/src/utils/crypto.ts` `establishSessionFromPreKeyBundle`: delete
`const theirIdentityKey = ...` (±3038) and its arguments.
- `deriveSessionKeyAsRecipient` (±3160): first parameter `myIdentityKeyPair`
deleted; callers on ±3420 no longer pick up `getEncryptionKeyPair()`.

### A5. Test + fixture

- `x3dhOracleVectors.test.ts`: `myIdentityKey` exits payload; vector type
  `bob.identityKey` is out. Old negative cases were retained; add one:
  **other recipient's PQ identity** (replace `myPqIdentityKey.publicKey`, private key
  fixed) → signature rejected. This is what proves the new bond is working.
- `pqHandshake.test.ts`: `responderIdentityKey` → `responderPqIdentityKey`
(1.216 B); The remaining `new Uint8Array(32)` must be changed because
  `assertLength` now rejects it (old test failed with long message — that
  correct, not regression).
- `fixtures/x3dhOracleVectors.json`: result of `-write`.

## Part B — KT log values

### B1. `packages/shared/src/ktValue.ts`

```
0        version = 2
1        keyVersion
2        pqIdentityKey      1216  → 2..1218
1218     signingKeyV2       1952  → 1218..3170
3170     updatedAtDay        4    → 3170..3174
```

- `KT_VALUE_V2_BYTES = 1 + 1 + XWING_PUBLIC_KEY_BYTES + ML_DSA_65_PUBLIC_KEY_BYTES + 4`.
- **Parser uses exact length**, not minimum: `value.length !== KT_VALUE_V2_BYTES` → reject. This is form validation, not compatibility: one
  valid length, the rest is not a KT value. (With `>=`, value with offset
  shift will be “successfully” parsed and the KT verdict will be random — a failure
  disguised as valid evidence.)
- `ParsedKtValue`: discard `identityKey` and `signingKey` (including constants
  `KT_ED25519_SIGNING_KEY_BYTES`).
- `encodeKtValueV2`: `pqIdentityKey` + `signingKeyV2` required, exact length.

### B2. `server/src/utils/keyTransparency.ts`

- `KtLogEntryInput`: remove `identityKey`/`signingKey`; `pqIdentityKey` is mandatory.
- `buildKtLogEntry`: tolak `pqIdentityKey.length !== XWING_PUBLIC_KEY_BYTES`
with `KT_V2_PQ_IDENTITY_INVALID` (separate reason from
  `KT_V2_SIGNING_KEY_INVALID`, so metrics can differentiate).
- `ktValueDigest` is unchanged.

### B3. `server/src/utils/ktIdentityLog.ts`

- `IdentityKeyChangeInput`: only `pqIdentityKey` + `signingKeyV2`.
- `publishIdentityKeyChange`: initial condition `pqIdentityKey?.length && signingKeyV2?.length`; `?? new Uint8Array(0)` for `pqIdentityKey` **removed**.
  - `identityKeysChanged(before, after)`: compare `before.pqPublicKey` vs
  `after.pqIdentityKey` and `before.signingKeyV2` vs `after.signingKeyV2`.
  **Delete** branch "v2 is not necessarily on both sides" — both sides always
  brings `signingKeyV2` after this pass, so the comparison becomes straightforward
  (not equal = rotation).
- `backfillKtV2IdentityOnLogin` **deleted in this commit**, not committed
  separate: it calls `publishKeyTransparencyEntry` with
  `identityKey`/`signingKey` are missing in B2, so leaving it stands for tree
  did not pass `tsc`. It also only exists for accounts that registered before logging in v2
  life — such an account never existed in greenfield. One package, without
  remaining references:
  - `ktIdentityLog.ts`: fungsi + `KtV2BackfillInput` + `KtV2BackfillDeps` +
his block comment (lines ±186–232); `publishKeyTransparencyEntry` is imported
    still used `publishIdentityKeyChange`.
  - `routes/auth.ts`: import (line ±91) and block `if` opt-in at login
    (±751–768, including `KT_V2_BACKFILL_ON_LOGIN` and `KT_V2_SERVER_URL`).
  - `server/tests/ktIdentityLog.test.ts`: two backfill tests (±377–415) and test
    wiring that locks the call (±418–424). The replacement is one assertion
    negatif: `assert.doesNotMatch(auth, /backfillKtV2IdentityOnLogin| KT_V2_BACKFILL_ON_LOGIN/)`, so that the path does not silently return.
  - Flag: `docker-compose.yml:184`; `scripts/check-status.mjs` entry
`PRIVACY_SWITCHES` (±101) **coincides** with row `STATUS.md:41` —
    `check:status` fails if only one edge is missing.
  - Documentation: docs/10 §10.15 (line ±1225), docs/34 item 7 (±318),
    docs/36 (±119), docs/43 flag table (KT backfill row).

### B4. Client comparator — `web/src/lib/ktBundleProof.ts` + `peerIdentityTrust.ts`

- `KtBundleCheckInput.identityKey` → `pqIdentityKey` (required). `parsed.pqIdentityKey`
  being the **only** identity comparison; `signingKeyV2` fixed
  compared to when sent.
- `KtVerdict.logIdentityKey` → `logPqIdentityKey`. Consumers: `peerIdentityTrust.ts`,
  `components/UserInfoPanel.tsx`, `ktBundleProofV2.test.ts`.
- `observePeerIdentityKey(peerId, pqIdentityKey, ...)`: pin argument becomes
  `pqIdentityKey` bundle. **No field `scheme`** in `PeerIdentityTrust`:
  the first recording ever in greenfield already contained the PQ key, so no
  there are cases of "old pins" that need to be ignored. `ktMismatch.servedKey/logKey` too
  contains PQ.
- `getPeerIdentityTrust` only reads KV blobs. Adopt `ID_PUB_*` pin
  (`legacyTrustedKey`) **deleted** before this pass, together
  `savePeerIdentityKey`/`getPeerIdentityKey` in `keychainDb.ts` and test
  its adoption; table `identityKeys` now does not store peer pins anymore.

### B5. `web/src/lib/messagePipeline.ts`, `server/src/routes/{keys,users,auth}.ts`

- Every `observePeerIdentityKey(peerId, bundle.identityKey, ...)` →
  `bundle.pqIdentityKey`; "key changed" gates use PQ.
- `keys.ts`: body zod only `pqIdentityKey`/`signingKeyV2`,
  `signedPreKey.pqKey`, `signatureV2` **required**; `buildBundleV2Message` top three
  field (`pqIdentityKey`, `pqSignedPreKey`, `signingKeyV2`); `previousIdentity`
select `{ pqPublicKey, signingKeyV2 }`; upsert bundle without
  `identityKey`/`key`/`signature`/`cryptoVersion`; OTPK `publicKey` exit
  `RETURNING` and response `/public-keys`.
- `users.ts` `PUT /me/keys`, `auth.ts` `/register` + re-sync login: idem.
- `/initial-session` only returns `initiatorSigningKeyV2`.

## Part C — remaining classic identity (one package)

**Already executed (2026-12-04)**, all in one package due to type
together change; table C8 below is a list of the findings, combed through
code.

1. **Scheme** `server/prisma/schema.prisma`: `Device` discard
   `publicKey`, `signingKey`, `cryptoVersion`;
   `pqPublicKey`/`signingKeyV2` is mandatory. `PreKeyBundle` leaves
   `pqIdentityKey`, `pqKey`, `signatureV2`. `OneTimePreKey` keeps
   `pqPublicKey`. Then `npx prisma generate`.
2. **Contract** `packages/shared/src/types.ts` (`ISignedPreKey`,
   `IOneTimePreKey`, `IDeviceTemplate`, `IPreKeyBundle`, `Participant`,
   `ProfileUser`, `ContactRecord`) + `pqBundle.ts` (three fields).
3. **Vault & keygen** `crypto.worker.ts`: four blocks `registerAndGenerateKeys`,
   `recoverAccount*`, `reEncryptBundleFromMasterKey` stop lowering
   `encryption`/`signing`/`signedPreKey` classic. `storePrivateKeys` /
   `retrievePrivateKeys` is just `pqEncryption`, `pqSignedPreKey`, `signingV2`,
   `masterSeed`. **Classic pairing accessor on `store/auth.ts` also removed**
   (`getEncryptionKeyPair`/`getSignedPreKeyPair`/`getSigningPrivateKey`,
   declaration 205–210 + implementation 1103–1136) and wrapper
   `getMyEncryptionKeyPair` (`utils/crypto.ts:916`). This is the root of `tsc`:
   ±30 callers (C8 row 1). **No version tag.** Instead, one form validation in
   `retrievePrivateKeys`: after `JSON.parse`, reject non-loading objects
   `pqEncryption`/`pqSignedPreKey`/`signingV2` with message "recover from recovery
   phrase". It checks the completeness of the data this code writes itself,
   instead of reading the second format.
4. **Seal admin token** `sealAdminTokenEnvelope`/`openSealedForDevice`:
   `crypto_box_seal` → `pq_box_seal_v2` (X-Wing); the `peerClassicalPk`
   param is gone.
5. **Identity surface**: - `safetyNumber.ts`: canonical `pqIdentityKey || signingKeyV2`, **both required and exact length** (1,216 / 1,952).
   Remove normalization 32/64 and branch "allow empty for legacy/fallback".
- `store/verification.ts`: `computeFingerprint` no longer drops to
     `peer.publicKey` if key pair is not available (return `null`);
     in `loadInitialStatus`, delete the comparison branch `storedKey === peer.publicKey` (that field is missing). The stored value remains a string
     plain fingerprint — **no scheme prefix**.
   - `deviceLinkTag.ts`: transcript `token|pqPublicKey|signingKeyV2`;
`LINK_TAG_TRANSCRIPT_VERSION` **still `'1'`** (the only form that
     ever existed).
   - `burner.ts`: link **4 parts** `#roomId:hostUserId:hostDeviceId:pqPk`,
     the parser demands `parts.length === 4` (rejecting 5/6 parts). Delete
     `hostClassicalPk`, `guestClassicalPk`, `pqOnly` (worker has ignored it
     — off parameters only), `burnerVersion` from state/payload, and
     `classicalPk` from body `POST /api/burner/rooms` as well as status response.
     The burner message payload no longer carries `burnerVersion`; host initializes
     unconditional X-Wing ratchet.
   - `deviceLinking.ts`, `linkHistory*`, `peerIdentityTrust`, profile UI.
- `transportClient.ts`: not just `senderDeviceKey` — event map
     `session:request_key`/`group:fulfill_key_request` (127/132) and
     `emitGroupKeyRequest` (1068) carries the classic `requesterPublicKey` used
     server as device key; change to PQ key (C8 row 2).
6. **Server**: `keyBundle.ts`, `mappers.ts`, `routes/keys|users|auth`,
   `ktIdentityLog.ts`, `keyTransparency.ts`, **`network/realtimeHandlers.ts`**,
   **`utils/deviceLinking.ts`**, **`pir/snapshot.ts` + `jobs/pirSnapshot.ts`**,
   **`utils/metrics.ts` (`LEGACY_V1_USAGE`)**, drill script
   (`kt-v2-drill-entries`, `client-drill-seed`, `client-restore-drill.ts/.sh`),
`sim/up.sh` and a shell script that copies `publicKey`. `audit-v1-residuals`
   **removed**, not adjusted: the "Device v1" concept no longer exists.
7. **Gate**: `scripts/pq-only-baseline.json` → `{}` and
`scripts/pq-only-exceptions.json` → `{}`; delete tier `hybrid-v2-identity`
from `EXCEPTION_TIERS` in `scripts/check-pq-only.mjs`. Output target:
`Guard PQ-only lulus (0 berkas ...)`.

### C8. Recomb 2026-12-04 — unrecorded dependency

Sections A–C only mention files that clearly use classical fields. Recomb to
the code finds paths that **use the missing types/parameters in this pass
but not yet listed** — all of them fail `tsc` or turn off the feature:

| # | Path | Touch points | Consequences if left behind |
|---|---|---|---|
| 1 | Classic key accessories | `store/auth.ts` 205–210/1103–1136; `utils/crypto.ts:916` | ±30 callers failed `tsc` |
| 2 | Classic public key as **device identity** in realtime keypath | `server/network/realtimeHandlers.ts` 624, 713 (`device.findFirst({ where: { publicKey } })`), 730–734; `utils/crypto.ts` 3166–3256 (`requesterPublicKey`, `sealForDevice(key, pq, classical)`, match `d.identityKey`); `lib/socketListeners.ts` 489–503; `lib/transportClient.ts` 127/132/1068; test `lib/__tests__/socketListeners.test.ts` 406/414 and `server/tests/realtimeHandlers.test.ts:43` | Feature stops, not just tsc: session/group key request can't route or seal |
| 3 | Consumer bundle `identityKey` | `utils/crypto.ts` 1119, 1197, 1325, 1576, 1616; `store/message.ts` 1890/1948/2274/2776; `store/burner.ts` 507/704 | Group key distribution + burner uses missing fields |
| 4 | Device linking (QR) still requires the classic key | `server/routes/auth.ts` `/link/claim` zod 32 B + `/link/approve` create + counter `LEGACY_V1_USAGE`; `server/utils/deviceLinking.ts` 74–144; `web/pages/LinkDevicePage.tsx` 219/227, `components/LinkDeviceModal.tsx:267`, `store/auth.ts:808`, `lib/deviceLinkTag.ts:51`, `lib/deviceLinking.ts:48`, `packages/shared/src/socket.ts` 165–166/230 | Link/restore device is dead; pending link rejects PQ-only payload |
| 5 | PIR snapshot | `server/pir/snapshot.ts` 23–43, `server/jobs/pirSnapshot.ts:81`, `server/tests/pirSnapshotJob.test.ts:34` | `select` column deleted → tsc; shard record changes contents |
| 6 | Contracts & scripts | `web/src/lib/api.ts` 385–387 (`/public-keys`); `web/scripts/client-restore-drill.ts:53` + `scripts/client-restore-drill.sh:141`; `server/prisma/schema.prisma` `PreKeyBundle.cryptoVersion` (145) & `Device.cryptoVersion` (99) | Client response type + drill failed; `db push` should drop the | column

The classic accessory caller details (line 1) are required to be converted, no left:
`utils/crypto.ts` 205, 208, 942, 1108, 1110, 1205, 1331, 1333, 1639, 2328, 3420–3422;
`store/verification.ts` 72–78; `components/UserInfoPanel.tsx` 164–172;
`components/UserInfoModal.tsx` 102–110; `lib/shadowVaultDb.ts:83`; `lib/groupMailbox.ts:258`;
`lib/transportClient.ts` 1068–1069; `lib/messagePipeline.ts` 401; `store/message.ts`
1890/1948/2274/2776; `store/burner.ts` 507/704; `store/auth.ts` 83–88 & 140 (`cryptoVersion`
on body bundles). Tests that fake the accessories:
`store/__tests__/{clearMessagesPreserveVault,offlineQueueGuard,sendMessageWatchdog}.test.ts`,
`lib/__tests__/{shadowVaultOrderIndex,linkHistoryMessages,groupMailbox}.test.ts`.

The three things on that route are **not name changes** and must be included in the review notes
security:

- `shadowVaultDb.getVaultKey()` derives the vault key from the classic private key
  (`crypto_generichash(32, privateKey)`). The new root must be selected consciously (private
  key X-Wing or `masterSeed`), not just "use PQ accessory"; value
  The old vault is no longer readable and it is valid pre-launch.
- `groupMailbox` uses the classic public key as the device identity for
  select envelope; the replacement must be the same PQ key as the one used
  `storeReceivedSessionKey` matches the envelope, otherwise the mailbox takes it
  silently incorrect items.
- `sealForDevice(key, pq, classical)` becomes pure X-Wing (`pq_box_seal_v2`),
  same as `sealAdminTokenEnvelope`; field obligation check in
  `socketListeners` is also simplified to just the PQ key.

Runtime contracts that don't fail `tsc` but must be tidied up:
`packages/shared/src/schemas.ts` `ParticipantSchema` (still receiving
`publicKey`/`signingKey`) and `cryptoSuite.ts` `CRYPTO_VERSION_V1` +
`describeCryptoSuite` that has no users — delete if `rg` confirms
empty, don't bring the version label into the UI.

Tests that have not been recorded and must be changed:
`server/tests/{realtimeHandlers,pirSnapshotJob,keyTransparency}` (assertion wiring
in 405–406 & 449 mentions `identityKey`/`Device.publicKey`), `keyBundle`,
`server/tests/legacyV1Metrics.test.ts` (deleted along with `LEGACY_V1_USAGE`), and
`web/src/lib/__tests__/{socketListeners,deviceLinking,pqHandshake}`.

## What **doesn't** need to be added (greenfield)

| Proposed revision 1 | Decision | Reason |
|---|---|---|
| `scheme: 'pq-identity-v1'` on peer pin | **cancelled** | No old pins; the first pin is already PQ. Schematic field = second read path. |
| Prefix `pq-identity-v1:` on fingerprint | **cancelled** | No old fingerprints; the old comparison branch is actually deleted. |
| `v: 2` tag on device vault | **cancelled** | No old vaults; just validate the completeness of the fields. |
| Marker `3` on burner link | **cancelled** | Just one link form (4 parts); version marker invites a second parser. |
| `backfillKtV2IdentityOnLogin` ported | **deleted in commit pass-19** (not a separate commit) | The pre-v2 account never existed, and the caller used the old form `publishKeyTransparencyEntry` → failed tree `tsc`. |
| Adopt `ID_PUB_*` (`legacyTrustedKey`) pin | **deleted** (before pass-19) | There are no old pins on the greenfield; the second read path is discarded with the test. |
| Two device keys (classic + PQ) in realtime key path | **cancelled** | The PQ key takes on the role of device identity completely; leaving classic `requesterPublicKey` = second path to be sealed |

## Execution order (one commit, gate per step)

```
1  schema.prisma + packages/shared (pqBundle, pqHandshake, ktValue, types)
   pnpm --filter @nyx/shared run build
   (cd server && npx prisma generate)
2  tools/dr-oracle (A2) → go vet ./... && go run . -write && go run . -check
3  crypto.worker.ts + crypto-worker-proxy.ts (A3, A4, C3)
4  web/src/utils/crypto.ts + messagePipeline.ts + transportClient.ts (A4, C4)
5  server routes/utils/scripts (B2, B3, B5, C6, C8 rows 2/4/5) — including deleting
   backfillKtV2IdentityOnLogin + flag KT_V2_BACKFILL_ON_LOGIN
6  client identity surface + accessors (B4, C5, C8 rows 1/2/3)
7  gate + docs (STATUS.md, docs/10, 34, 36, 43) + CHANGELOG + ledger
```

Steps 1–6 cannot be green `tsc` until they are complete; don't commit it
middle. Run the entire matrix below on the final tree, then commit.

## Verification matrix

```
pnpm --filter @nyx/shared run build                       # 0
(cd server && npx prisma generate && npx tsc --noEmit)    # 0
(cd web && npx tsc --noEmit)                              # 0
(cd tools/dr-oracle && go vet ./... && go run . -check)   # OK, no drift
pnpm -r --if-present run test                             # includes 4 oracle tests
node scripts/check-pq-only.mjs                            # "0 files", Tier A 0
pnpm run check:status                                     # 0 (STATUS.md line is also missing)
! rg -q 'KT_V2_BACKFILL_ON_LOGIN|backfillKtV2IdentityOnLogin' \
    server/src server/tests scripts docker-compose.yml     # without any remaining references
! rg -q 'getEncryptionKeyPair|getSigningPrivateKey|getSignedPreKeyPair|getPeerIdentityKey|legacyTrustedKey|ID_PUB_|cryptoVersion' \
    web/src server/src server/scripts web/scripts scripts   # only PQ/new name
                                                           # (history comments removed too)
pnpm run lint                                             # 0 error
pnpm -r run build                                         # web: tsc -b && vite build
```

Tests that are required to change and must be passed: `pqHandshake`, `x3dhOracleVectors`,
`x3dhOracleInterop`, `deviceLinkTag`, `linkHistory`, `burnerV2RootKey`,
`server/tests/{pqBundle,keyBundle,ktIdentityLog,keyTransparency}` (in
`ktIdentityLog`: backfill/wiring test replaced negative assertion in B3), client
`ktBundleProofV2` + `peerIdentityTrust`. Mandatory additions:
burner links 4 sections accepted, 5 and 6 sections rejected; vault without
`pqEncryption`/`signingV2` rejected with restore message; safety number refused
`signingKeyV2` which is not 1.952 B.

## Risks & mitigation

| Risk | Mitigation |
|---|---|
| Dev local data (pin/fingerprint/vault/link) is in old format | Cleaned once on dev device; no compatibility code. Not a release risk: users don't exist yet. |
| KT entries of other lengths are parsed as 3.174 B | exact length parser (B1) |
| The oracle vector is "fixed" by changing the tests, not the code | `-write` then `-check`; negative case identity PQ plus (A5) |
| Security review | note in ledger: transcript now binds target key `ctId`; there is no DH/classic missing from the v2 line because it is not used |
| Old session/vector | void by design; valid due to pre-launch without data (docs/43 §43.1) |

## Which **isn't** done

- Removed X25519 from inside the X-Wing (hedge hybrid; save 64 B, out of
  konstruksi libsodium/circl).
- Change `HANDSHAKE_V2_VERSION` or wire size/padding.
- Rewrote v1 vector `tools/dr-oracle` (frozen ratchet test material).
- Added schema/version markers for data that never existed.

## Status eksekusi (2026-12-04)

Part C is completed in one package (shared type changes): Prisma schema, contract
`@nyx/shared` (`pqBundle`, `types`, `schemas`), server (routes/utils/scripts),
worker keygen/OTPK/burner/ratchet group, proxy, auth store, `utils/crypto.ts`,
safety number, device linking/tag, client+server burner, contact store, UI, and
gate. `scripts/pq-only-baseline.json` and `pq-only-exceptions.json` are now `{}`;
tier `hybrid-v2-identity` removed from `scripts/check-pq-only.mjs`.

Directed matrix executed before commit (not full suite): shared
build; `prisma generate` + `tsc` servers; web `tsc`; `go vet` + `-check` (without
drift); `check-pq-only` (0 files); `check:status`; `lint` (0 errors); web build
+ servers; Impacted tests server (10 files) and web (10 files). Review notes
security: [`03-security-review-c.md`](./03-security-review-c.md).

## Final sweep after CI (2026-12-05)

A recheck of the plan to code after Parts A–C were committed found a remainder
small outside the C8 list; everything is tidied up:

- `packages/shared/src/cryptoSuite.ts`: `CRYPTO_VERSION_V1`,
`CryptoSuiteDescriptor`, and `describeCryptoSuite` (descriptor `nyx-v1`
  X25519/Ed25519) deleted — `rg` confirms no user. This is item C8
  which has not yet been executed. `CRYPTO_VERSION_V2`/`PQ_V2_PRIMITIVES` fixed (one
  suite, still exported).
- `web/src/store/auth.ts`: import `CRYPTO_VERSION_V2` left after
  `cryptoVersion` out of body bundle deleted.
- `PqDrSessionRecord` (`web/src/lib/storage/types.ts`), `store/conversation.ts`,
and test `keychainResidualSqlite`: field `peerClassicalPk` (write-only, no
  ever read) deleted; PQ-DR session peer identities are no longer named classic.
- `server/scripts/load-test-user.ts`: device load test creation still writing
  `publicKey`/`signingKey` and `pqPublicKey: null`, which have been rejected by the schema.
  Now `pqPublicKey`/`signingKeyV2` with X-Wing/ML-DSA length. This script is in
  outside `include` tsconfig server, so `tsc` CI doesn't catch it.
- `server/src/utils/keyTransparency.ts`: header comment still mentions value
  log v1(`identityKey`/`signingKey`); updated to v2 form 3.174 B
  (`docs/34`). `docs/32` §32.2 intentionally remains as a v1 era design note
  (the banner at the top of the document says so).
- `web/src/lib/peerIdentityTrust.ts`'s comment is still exemplary
  `bundle.identityKey`/`savePeerIdentityKey` (both no longer exist);
  renamed the current PQ field without changing behavior.
- Summary `scripts/check-pq-only.mjs` still prints `hybrid v2 identity: 0`
  for tiers that have been removed; the label is discarded from the gate output.

There are no other plan items left: schema, contract `@nyx/shared`,
worker/proxy, server, identity surface, gate, and document are compliant
Parts A–C above.
