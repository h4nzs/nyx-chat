# 16 — Groups

How group conversations are created, how metadata and messages are encrypted, how sender keys are distributed, and how membership changes are handled.

> **Group privacy model (docs/26 blueprint, current code).** The privacy tiers are shipped; this document describes their current implementation:
>
> | Tier | What it does | Section |
> |---|---|---|
> | **T1** | Sender pseudonyms — metadata v3 carries `pseudonymMap` + `members` (roles); a group sender's `senderId` on the wire is a per-epoch random pseudonym, never the account id. Receipts are **aggregate only** (`ReceiptBatch` carries no reader identity — the old per-reader `MessageStatus` rows are gone). | 16.4, 16.7 |
> | **T2** | Sender keys are sealed per target device (`pq_box_seal_v2`) and delivered through the **group mailbox** (`POST /api/groups/:id/mailbox`, `KEY_ENVELOPE` tagged `HMAC(deliveryToken, "nyx-mailbox-v1")`); `group:fulfilled_key` is the pairwise fallback when the mailbox or token is unavailable. | 16.4 |
> | **T3b** | Blinded membership discovery via per-member **delivery tokens** (`UserHiddenConversation.tokenHash`, `tokenEpoch`, `expiresAt`) and anonymous `POST /api/groups/sync` (optional Privacy Pass). | 16.5, 16.5.1 |
> | **T4** | Opt-in application-level **cover traffic** (`COVER` silent type, adaptive Poisson scheduler in `web/src/lib/coverTraffic.ts`, drop-after-decrypt). | 16.7 |
> | **PCS-lite** | Periodic group era rotation (24 h or 500 messages, admin only) via `POST /api/groups/:id/epoch` + `rotateGroupKey('periodic_rotation', true, newToken)`. | 16.4 |
>
> Design rationale, threat model, and residual leaks: **docs/26-group-privacy-blueprint.md** and **docs/37-privacy-closure-plan.md**. The legacy v1 group format (keyId routing, chain-encrypted metadata, 32/36-byte envelopes) was removed (`docs/38`); there is no v1 reader.

## 16.1 Overview

Groups use the **Sender-Key ratchet v2** with **client-side fan-out**. The server is a blind relay: it never sees group keys, member names, or message content — only opaque conversation/group-state rows, sealed envelopes, and ciphertext.

**Key files:** `web/src/store/conversation.ts` (group creation + metadata), `web/src/utils/crypto.ts` (`ensureGroupSession`, `sendGroupSenderKeyDistribution`, `rotateGroupKey`, `encryptGroupMetadata`, `decryptGroupMetadata`), `web/src/lib/keychainDb.ts` (sender-key state at rest), `web/src/lib/groupMailbox.ts`, `web/src/lib/groupEra.ts`, `web/src/lib/groupPseudonyms.ts`, `web/src/lib/groupEpochRotation.ts`, `web/src/lib/groupMetadataRotation.ts`, `web/src/lib/groupSync.ts`, `web/src/store/message.ts` (group send path), `server/src/routes/conversations.ts`, `server/src/routes/groups.ts`, `server/src/utils/groupAccess.ts`, `server/src/utils/adminCapability.ts`, `server/src/utils/groupTokens.ts`, `server/src/utils/groupMailbox.ts`.

## 16.2 Creation flow

```mermaid
sequenceDiagram
    participant C as CreateGroupChat
    participant S as conversation store
    participant API as Server
    C->>S: createGroup(name, userIds)
    S->>S: generateDeliveryTokenMap([...userIds, user.id]) + adminToken + adminSecretHash
    S->>API: POST /api/conversations { userIds, isGroup:true, encryptedMetadata:null, deliveryTokens, adminSecretHash }
    API-->>S: { id, authSecret, ... }
    S->>S: generatePseudonymMap; encryptGroupMetadata({ title, participants, authSecret, v:3, generation:1, pseudonymMap, deliveryTokenMap, members })
    S->>API: PUT /api/conversations/:id/details (X-Group-Token: authSecret)
    S->>S: storeMyAdminToken(id, adminToken); emitMetadataUpdated -> conversation:updated / metadata:updated
```

- The server create route (`conversations.ts`) **requires** `deliveryTokens` for every participant and a valid `adminSecretHash` (`^[a-f0-9]{64}$`) for groups; without them the request is rejected (`DELIVERY_TOKEN_REQUIRED`, invalid admin hash).
- `authSecret` is the group's blind authorization token; the server stores only its hash (`GroupState.authSecret`). Clients send `X-Group-Token` on group mutations and `X-Admin-Token` for admin ops.
- `encryptGroupMetadata` calls `ensureGroupSession` itself, minting the creator's sender state (`CK`, `chainId`, `metadataKey`) if absent. The sender key is distributed lazily on the first group send (`sendMessage` → `ensureGroupSession` → `emitGroupKeyDistribution`) or when the `GROUP_KEY` envelope is posted to the mailbox.

## 16.3 Metadata encryption

- Group metadata (title, description, avatar, `participants`, `authSecret`, `v:3`, `generation`, `pseudonymMap`, `deliveryTokenMap`, `members`) is encrypted with the era's dedicated 256-bit **`metadataKey`** — not a chain position. Any chain advance cannot invalidate it.
- Wire wrapper v2 (`encryptGroupMetadata`): `{ v: 2, kind: 'group_metadata', sigV: 2, chainId, ct (XChaCha20-Poly1305 envelope), signature, senderDeviceKey, senderKeyId }`. The writer signs `ct` with ML-DSA-65 (`PQ_V2_DOMAINS.GROUP`). A wrapper without `sigV === 2` or `senderKeyId` is rejected.
- `decryptGroupMetadata` finds receiver states for `(conversation, chainId/senderDeviceKey)`, checks `senderKeyId = BLAKE2b-256("NYX-PQ-GROUP-V4" || signingKeyV2)[:8]`, verifies the ML-DSA signature, then opens `ct` with the era `metadataKey`. No matching state logs `era metadataKey is not available yet` / `no matching era state (metadata rejected)` and requests that era's key once (`unknownEraKeyRequested` per `conversationId_meta_<chainId>`).
- **Persistence:** the decrypted metadata is persisted by `resolveGroupMetadata` → `shadowVault.saveConversation` (`decryptedMetadata` sealed in the local SQLite vault), so reloads reuse the cache instead of decrypting again. Participant IDs are additionally cached via `saveCachedGroupParticipants`; writers keep their own self-receiver state carrying `signingKeyV2` so they can re-read their own blob.
- **Anti-regression:** a stale persisted `METADATA_UPDATED` row can no longer overwrite a newer, already-decrypted blob in the conversation store (`addOrUpdateConversation` / `updateConversation`).

## 16.4 Sender-key distribution & rotation

- Each sender maintains its own chain `{ CK, N, initialCK, chainId, metadataKey }` per conversation (`groupSenderStates`); each recipient maintains **one receiver state per `(conversation, senderDeviceKey)`** carrying `{ CK, N, eraCK, chainId, metadataKey, skippedKeys, signingKeyV2, senderKeyId, senderUserId }` (`groupReceiverStates`) — all encrypted at rest in the SQLite `KeyStore` (`ENC1:`).
- **Single distribution path — `sendGroupSenderKeyDistribution`** (`web/src/utils/crypto.ts`): seals the chain key at its **initial state** (`initialCK`, iteration 0; or the current `CK/N` if no `initialCK` is stored) so late joiners can derive earlier message keys and decrypt metadata. Distribution envelope **v5 only** (`packages/shared/src/groupEnvelope.ts`, docs/04 §4.6):
  `[0x05][u8 uidLen][senderUserId][chainId(8)][u32 iter][CK(32)][metadataKey(32)][senderKeyId(8)][signingKeyV2(1952)][signature(3309)]`.
  The sender signs the conversation-bound digest with ML-DSA-65 (`PQ_V2_DOMAINS.GROUP_ENVELOPE`); the payload is sealed per target device with `pq_box_seal_v2` (X-Wing). Unsigned v2/v3/v4 and v0/v1 envelopes are rejected with a warning, a system message, and a toast (`reportLegacyGroupKeyIgnored`) — no downgrade path.
- **Receive verification** (`handleGroupKeyDistribution`): rejects mismatched `senderKeyId` (`…KEY_ID_MISMATCH`), invalid signature (`GROUP_ENVELOPE_SIGNATURE_INVALID`), a device key that does not belong to the claimed `senderUserId` (anchored to that account's prekey bundle: `GROUP_ENVELOPE_SENDER_UNVERIFIED`), and a pseudonym mapped to another account (`GROUP_ENVELOPE_PSEUDONYM_MISMATCH`). Only then may a receiver state carry `senderUserId`. Message decryption compares the plaintext author against that account (`GROUP_SENDER_IDENTITY_MISMATCH`). Eras keyed by `chainId` route via `pickChainState` (live states first, then archives).
- **Delivery transport:** `postGroupKeyEnvelopes` (`groupMailbox.ts`) posts `KEY_ENVELOPE` items to `POST /api/groups/:id/mailbox` with tag `HMAC(memberDeliveryToken, "nyx-mailbox-v1")`; the server stores opaque items per group epoch (TTL 7 days, max 32 items per post, 8 KiB payload per item, max 200 items / 256 KiB per pull). Envelopes not delivered stay on the relay path `group:fulfilled_key` (`sendGroupKeyDistributionPairwise`), used when the mailbox or the token map is absent. `group:request_key` is routed server-side by `targetDeviceKey` when `targetSenderId` is an unresolvable pseudonym.
- **Rotation invariants:**
  - `fulfillGroupKeyRequest` / metadata redistribution always seal at `(initialCK, N=0)` so late joiners can still decrypt the metadata.
  - Metadata mutations re-send the **same era** via `redistributeCurrentGroupKey`; a fresh era is minted only when the sender state is empty or on an explicit rotation.
  - **`rotateGroupKey(conversationId, reason, isActive, newAuthSecret?)`:** deletes only the local sender state (other senders' eras and all receiver archives are preserved), POSTs `/api/conversations/:id/key-rotation` (admin token recorded server-side as `updatedAt`), and when a new `authSecret` or non-membership reason applies, rebuilds metadata with a new `generation` and fresh `pseudonymMap` (`buildRotatedGroupMetadata`), PUTs `/details` with the new group token and emits `metadata:updated` for online members. It also posts a sealed mailbox `META` notice (tiny trigger, no metadata body, chunked 32 items per request) to every current member except the sender; offline members pull it on their next mailbox tick and fetch the latest signed metadata over OHTTP with their member token (`syncGroupMetadataFromServer`, retried while the app is running; app reload syncs membership metadata). Key envelopes independently trigger the same metadata refresh. Limit: removed/kicked members are not notified and a revoked membership token/grant cannot pull; mailbox notices expire after 7 days. When `isActive`, it redistributes the current key (or calls `ensureGroupSession(..., force)` to mint a new era) and clears `requiresKeyRotation`. The admin capability token is re-sealed to the other admins (`distributeAdminToken`).
  - Roster changes in `updateConversation` do not force-rotate on their own; rotation is the explicit admin/membership step (`conversation:participant_removed` / `group:participants_changed` mark `requiresKeyRotation`).
- **Periodic era rotation (PCS-lite):** `web/src/lib/groupEpochRotation.ts` + `groupEpochPolicy.ts` — only admins, decided by 24 h age or 500 messages since the last epoch (`GROUP_EPOCH_MAX_AGE_MS`, `GROUP_EPOCH_MAX_MESSAGES`); loop starts in `App.tsx` (initial delay 2 min, cadence 15 min). `POST /api/groups/:id/epoch` (admin) rotates the group token (`rotateGroupToken`: new opaque token, `groupEpoch + 1`, 24 h expiry, member rows move to the new epoch). The new token is stored as `pendingToken` **before** `rotateGroupKey(..., 'periodic_rotation', true, newToken)` re-encrypts metadata; `resumePendingGroupRotations()` finishes an interrupted rotation on shell start. `GET /api/groups/:id/epoch` returns `{ epoch, rotatedAt, createdAt, messageSeq }`.

## 16.5 Membership operations

| Op | Client | Server |
|---|---|---|
| Add participant | `addParticipants` | `POST /api/conversations/:id/participants` (`X-Group-Token` via `authorizeMemberMutation`; blocked-pair check; 10/min per token hash; `deliveryTokens` required → 400 `DELIVERY_TOKEN_REQUIRED`; writes membership rows `createOnly` with `tokenEpoch = groupEpoch`; emits `conversation:new` to the new users and `group:participants_changed` to `targetRecipients`) |
| Remove participant (kick) | admin action | `DELETE /api/conversations/:id/participants/:userId` (`X-Admin-Token` only via `authorizeMemberRemoval`; transaction rotates the group token + `groupEpoch` and refreshes remaining member rows, deletes the membership; emits `conversation:participant_removed` + `group:participants_changed`; sends `conversation:deleted { reason:'removed' }` to the kicked user; returns `{ authSecret, epoch, expiresAt }`) |
| Leave | member | `DELETE /api/conversations/:id/leave` (`authorizeMemberLeave`: valid `X-Group-Token` **or** the caller's own membership row; deletes the membership, emits the same removal events; 204; does **not** rotate the group token) |
| Purge | admin | `DELETE /api/conversations/:id/group` (`authorizeGroupPurge`: group token → admin token → zero `UserHiddenConversation` rows, else 409 `MEMBERS_REMAIN`; deletes the conversation) |
| Hide | local/swipe | `DELETE /api/conversations/:id` only emits `conversation:deleted { reason:'hidden' }` to the caller |

- **Kick ≠ permanent delete on the client.** `conversation:deleted` with `reason: 'removed'` calls `removeConversation(id, { preserveHistory: true })` → `forgetConversation` (hides the row, keeps Shadow Vault messages and the whole group state: sender/receiver states, era archive, skipped keys). The retained state only opens previously received eras — the post-kick era never reached the member. A local delete (`reason: 'hidden'`) clears history and state.
- A sender with `requiresKeyRotation` set (`conversation:participant_removed` / `group:participants_changed`) rotates its sender key on the next send (`ensureGroupSession(forceRotate)`), so a removed member cannot read messages from the new era. `group:participants_changed` also refreshes the metadata via `fetchConversationMetadata` and may fire `fireGhostSync`.

### 16.5.1 Admin capability token & membership tokens

The server never learns roles (opaque mailbox), so authorization = possession of a capability:

- **Creation:** `createGroup` generates a random 256-bit admin token client-side; the server receives only its SHA-256 hex (`Conversation.groupState.adminSecretHash`, validated `^[a-f0-9]{64}$`). The client caches the plaintext token per conversation in KvStore key `nyx_group_admin_tokens` (`ENC1:`), hydrated in `loadConversations`.
- **Guard:** `requireAdminCapability` (`server/src/utils/adminCapability.ts`) gates kick (`DELETE /:id/participants/:userId`), `POST /:id/key-rotation`, `GET/POST /api/groups/:id/epoch`, and the purge (`DELETE /:id/group`) via header `X-Admin-Token` (constant-time compare against `hashAdminToken`). **NULL hash = fail-closed**; a missing conversation answers 404 except on details, which keeps the legacy **403** contract (`BLIND_AUTH_REQUIRED`). `PUT /:id/details` requires a valid group member token (`X-Group-Token`) only, because the encrypted metadata holds group permissions and the server cannot read them; receivers validate sensitive transitions (`isAuthorizedGroupMetadataUpdate`).
- **Where the checks live:** every group-route decision is a testable util (`server/src/utils/groupAccess.ts` for membership/leave/details/rotation/purge; `adminCapability.ts` for admin). `server/tests/groupAccess.test.ts` locks the status codes, message strings (`BLIND_AUTH_REQUIRED: …`, `ADMIN_AUTH_REQUIRED: …`, `MEMBERS_REMAIN: …`) and the gate ORDER (token → admin → member count).
- **Distribution:** `distributeAdminToken` seals the token pairwise (`pq_box_seal_v2`) to each target device and relays it via `group:fulfilled_key` with `adminToken: true` (processed as a capability, never as a chain key). It is called from `rotateGroupKey` to re-seal the token to the other admins listed in the group `members`; the creator already holds it from `createGroup`.
- **Trade-off:** the server cannot distinguish admins from a stolen token, and the token stays valid until it is rotated (make sure to rotate after removing an admin).

**Membership/delivery tokens (`utils/groupTokens.ts`):** 32 random bytes → 43-char base64url, stored hashed in `UserHiddenConversation.tokenHash`; rows carry `tokenEpoch` (must equal `groupState.groupEpoch` or the token is `stale`) and `expiresAt` (`MEMBER_TOKEN_TTL_MS` 7 days, `TOKEN_REFRESH_GRACE_MS` 24 h — an expired token may pull/refresh, never post). `POST /api/groups/token/refresh` extends `expiresAt`; `POST /api/groups/sync` is the anonymous membership/sync path (`web/src/lib/groupSync.ts`, tokens in the body, optional Privacy Pass via `POST /api/groups/pp/issue` + `/pp/redeem`; `PP_SYNC_REQUIRED=1` enforces it). Privacy Pass also backs an anonymous per-epoch send quota (`scope: 'send'`, one single-use proof per send, issued for the rotated recipient handle + UTC-day epoch; replay and cross-epoch proofs rejected; always enforced on `POST /api/mailbox/post` with `ppProof`; 1:1 issue uses the enrolled member token without a group token; a stored idempotent retry returns `duplicate: true` before proof redemption, and the client does not retry on `PP_PROOF_SPENT`). `PP_SYNC_REQUIRED=1` and sealed send fail closed (`403 PP_PROOF_REQUIRED`; spent send proofs answer `403 PP_PROOF_SPENT`). `DELETE /api/groups/:id/membership` revokes a caller's own row (`410 TOKEN_STALE` when the epoch moved). The **group token** (`GroupState.authSecret`) has its own 24 h TTL (`groupTokenExpiresAt`, `GROUP_TOKEN_TTL_MS`); rotation replaces the hash and bumps the epoch, so old group tokens stop working once the epoch changes. `GET/POST /api/conversations/:id/membership-token` lets a member enroll a token hash for a 1:1 conversation, but a group answers `409 GROUP_TOKEN_MANAGED_BY_METADATA` when the presented token does not match the creator-issued hash (group membership tokens are managed through metadata). A matching group token may pass `mailboxGrantToken` to update only `mailboxGrantHash` after block rotation; membership auth stays on the original token while the rotated mailbox handle is stored as a sealed local override and handed to every other member through sealed `COVER` mailbox items (skipping the blocked peer), so offline members learn it on their next pull. Control posts are chunked at `MAILBOX_MAX_ITEMS_PER_POST=32` (40 targets = 32+8; the 500-member cap needs at most 16 posts for the handoff, within the 30 post requests/min per-handle limit). If a later chunk fails, the grant hash and local override roll back and already-notified chunks receive a `token:null` (unblock: restore-current) correction; limits stay: the blocked peer is deliberately skipped, a removed/kicked member is not notified, and the mailbox TTL is 7 days.

## 16.6 Group info & UI

- `GroupInfoPanel` / `EditGroupInfoModal` show/edit the decrypted metadata; `ParticipantList` renders members from the decrypted `members`/`participants` list (profile enrichment via `useUserProfile`); `AddParticipantModal` picks users and triggers the add flow. Admin-only actions check `amIGroupAdmin` / `getMyGroupRole` locally.
- **Group permissions** live in encrypted metadata (`GroupMetadataV3.permissions`: `sendMessages`, `editGroupInfo`, `addMembers`, each `everyone` or `admins`) with Signal defaults (`everyone`). `GroupPermissionsCard` in the info panel lets admins change them; `web/src/lib/groupPermissions.ts` resolves helpers (`canUserSendMessages`, `canUserEditGroupInfo`, `canUserAddMembers`) and validates incoming metadata transitions against the signer's role. The composer and message store block non-admin sends in admins-only groups, and incoming/history messages from non-admins are dropped there.
- **Group system notices** are end-to-end encrypted control events (`group_system` silent payload with a stable `event.id`) for title/description/avatar changes, member add/remove/leave, role changes, and permission changes. Both live delivery and history replay validate the sender against the current permissions, then store a local centered `SYSTEM` message (`isGroupNotice`) with a deterministic id so replay does not duplicate it. The payload never includes plaintext metadata beyond the changed title.

## 16.7 Edge cases & invariants

- **Metadata missing → "Unknown":** mitigated by persisting decrypted metadata; if it still happens, `repairSecureSession` / a ghost sync re-fetches the group key.
- **Member sends before metadata decrypt:** non-creator members reconstruct the participant list from `getCachedGroupParticipants` (opaque-mailbox fallback) so they can send immediately.
- **Key rotation pending:** `requiresKeyRotation` flag + `fireGhostSync` reconcile state after a metadata/participant mismatch.
- **Stale metadata replay:** persisted `METADATA_UPDATED` rows cannot overwrite a newer decrypted blob.
- **Pre-join forward secrecy:** messages from eras a member never possessed are permanently undecryptable; the unknown-era key request runs once per `chainId` (`unknownEraKeyRequested`).

### 16.7.1 Era invariants

1. **Multi-era receiver state.** Receiver states carry an era anchor (`eraCK` = chain key at N=0 of the era) and a random 64-bit `chainId` minted per era. Before a new era overwrites the current state, `archiveGroupReceiverState` archives the old state under `` `${id}#era_${chainId}` `` (max 5, `MAX_ARCHIVED_RECEIVER_STATES=5`) and it stays routable through `pickChainState` (live states first, then archived). Never overwrite a live era.
2. **Idempotent receive.** A re-delivered distribution for the same era is a no-op: `isSameEraDistribution` (`groupEra.ts`) compares `eraCK`/`CK`/`N`; `isArchivedEraReplay` detects an envelope whose `chainId` is already archived. Neither rewinds a receiver that has advanced.
3. **Persist-before-render.** Successful `reDecryptPendingMessages` results are written to the Shadow Vault; `upsertMessages` rejects failure bubbles (`m.error` or failure strings) so poisoned rows cannot overwrite valid messages. Re-decrypt runs when metadata **newly** decrypts in `addOrUpdateConversation`.
4. **Targeted heal.** Key requests go to the sender of the failed message (pseudonym → userId resolve), not to the whole group; `reDecryptPendingMessages` is hooked to metadata decrypt. Skipped message keys live **inside** the receiver record (`sender_message_keys` style) and are capped (LRU 200/conversation) so repeated reloads still decrypt.
5. **Authenticated distribution (v5).** Every accepted distribution is ML-DSA-signed, the sender device key is anchored to `senderUserId`, the pseudonym map is cross-checked, and a receiver state stores `senderUserId`, `signingKeyV2`, `senderKeyId`. Message decryption enforces `GROUP_SENDER_IDENTITY_MISMATCH`; a metadata-driven audit drops states whose pseudonym belongs to another account.
6. **Metadata is out of the chain.** Encrypted with the era `metadataKey`, signed by the writer, no chain position; v1 chain-encrypted metadata is gone.

### 16.7.2 Historical rewrite notes (current behavior)

- The group sender-key pipeline follows libsignal's `sender_keys.rs` model: `chainId` is random per era (not derived from CK), `keyId = CK[0:8]` is gone from v2 wrappers, routing uses `chainId` (`pickChainState`).
- One `SenderKeyRecord` per `(conversationId, senderDeviceKey)` with device-keyed ids, `chainId`-carrying states, and skipped message keys inside the record.
- The single distribution path (`sendGroupSenderKeyDistribution`) serves create, rotate, fulfill, and the `SYSTEM_KEY_REQUEST` reply. The duplicated manual seal loops and legacy readers are deleted.
- `group:request_key` is routed by `targetDeviceKey` (`Device.pqPublicKey` → userId) when `targetSenderId` is an unresolvable pseudonym.
- `decryptMessage`'s signing-key fallback fetch is guarded (`!keyToUse`) so it never runs per message and burns the OTPK quota (30 per pair per day, fail-closed 429).

## 16.8 Files to know

| File | Role |
|---|---|
| `web/src/store/conversation.ts` | `createGroup`, `addOrUpdateConversation`, `updateConversation`, participant ops, kick/membership handling |
| `web/src/utils/crypto.ts` | `ensureGroupSession`, `sendGroupSenderKeyDistribution`, `handleGroupKeyDistribution`, `encryptGroupMetadata`, `decryptGroupMetadata`, `rotateGroupKey`, `redistributeCurrentGroupKey`, `forceRotateGroupSenderKey` |
| `web/src/lib/keychainDb.ts` | sender/receiver ratchet state, era archives (`archiveGroupReceiverState`), skipped keys (LRU-capped), cached participants, at-rest encryption |
| `web/src/lib/groupEra.ts` | `isSameEraDistribution`, `isArchivedEraReplay`, `pickChainState` (pure, unit-tested) |
| `web/src/lib/groupMailbox.ts` | mailbox `KEY_ENVELOPE` / `KEY_REQUEST` / `META` / `COVER` posts + pulls (tag `nyx-mailbox-v1`) |
| `web/src/lib/groupPseudonyms.ts` | pseudonym + delivery-token maps, admin token (`generateAdminCapabilityToken`, `storeMyAdminToken`, `hydrateMyAdminTokens`) |
| `web/src/lib/groupPermissions.ts`, `web/src/components/GroupPermissionsCard.tsx` | encrypted group permissions, metadata transition validation, admin controls |
| `web/src/lib/groupSystemMessages.ts` | encrypted group moderation system notices (`group_system`) |
| `web/src/lib/groupMetadata.ts` | `resolveGroupMetadata` (decrypt + persist decryptedMetadata) |
| `web/src/lib/groupMetadataRotation.ts` | `buildRotatedGroupMetadata` (v3, generation+1, fresh pseudonym map) |
| `web/src/lib/groupEpochRotation.ts` / `groupEpochPolicy.ts` | periodic PCS-lite rotation loop + pure `decideEpochRotation` |
| `web/src/lib/groupSync.ts` | anonymous membership sync (`POST /api/groups/sync`) |
| `web/src/lib/coverTraffic.ts` | adaptive Poisson cover scheduler (T4) |
| `web/src/lib/messagePipeline.ts` | `GROUP_KEY_DISTRIBUTION` / `GROUP_KEY` control handling, `metadataKey` decrypt |
| `server/src/routes/conversations.ts` | create/details/participants/kick/leave/group purge/hide/key-rotation |
| `server/src/routes/groups.ts` | `/sync`, `/token/refresh`, `/pp/issue`, `/pp/redeem`, `/:id/mailbox`, `/:id/mailbox/pull`, `/:id/epoch`, `/:id/membership` |
| `server/src/utils/groupAccess.ts` | token → admin → member-count gates + contract strings |
| `server/src/utils/adminCapability.ts` | `extractHeader`, `hashAdminToken`, `isAdminTokenValid`, `requireAdminCapability` |
| `server/src/utils/groupTokens.ts` | opaque tokens, `rotateGroupToken`, `refreshMemberToken`, `evaluateMemberToken`, TTL constants |
| `server/src/utils/groupMailbox.ts` | mailbox post/pull storage + validation |
| `server/src/network/realtimeHandlers.ts` | `group:request_key`, `group:fulfilled_key` (fallback path) and admin-token relay |
