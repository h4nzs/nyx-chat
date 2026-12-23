# 09 — Database

## 9.1 Overview

- PostgreSQL 18 (prod), accessed exclusively through Prisma 7 with `@prisma/adapter-pg` (`server/src/lib/prisma.ts`) and a temporal-bucket Prisma extension (`bucketTemporalArgs` rounds timestamps to 15-minute buckets).
- **Migration flow: `prisma db push`** (no `migrate deploy`). `prisma.config.ts` resolves `DIRECT_URL || DATABASE_URL` (dotenv).
- `server/prisma/migrations/0_init/` is a baseline SQL snapshot for history; deployments apply schema via `prisma db push` in CI and on the VPS.
- Extensions: `pg_trgm`.

## 9.2 Schema (20 tables)

```mermaid
erDiagram
    User ||--o{ Device : has
    User ||--o{ Authenticator : owns
    Device ||--o{ PreKeyPage : holds
    Device ||--o| PreKeyBundle : owns
    Device ||--o{ RefreshToken : mints
    Device ||--o{ PushSubscription : registers
    Device ||--o{ SessionKey : stores
    Conversation ||--o{ SessionKey : has
    Conversation ||--o{ UserHiddenConversation : hidden_by
    Conversation ||--o| GroupState : group_only
    Conversation ||--o{ MessageRequest : request_state
```

Tables without foreign keys intentionally: `Story`, `BlockedUser`, `UserHiddenConversation` (sealed userId), `UploadedObject`, `Report`, `DeletedAccount`, `MailboxItem` — sealed identity/tags instead of a linkable graph (cleanup is explicit).

| Table | Purpose |
|---|---|
| `User` | `usernameHash`, `oprfIndex` (OPRF search), `shareId`, password hash, sealed `encryptedProfile` + `profileVersion` anti-rollback, onboarding/verification flags, sealed contact bundle, bundled timestamps, ban state (`banReason` enum), dead-man's-switch (`lastActiveDay`, `autoDestructDays`), `deletionStartedAt` |
| `Device` | per-device X-Wing public key, ML-DSA-65 `signingKeyV2`, optional encrypted private key, sealed name, peppered `fingerprint` and `installationTag`, bucketed `lastActiveAt` |
| `PreKeyPage` / `PreKeyBundle` | PQX3DH key material: pages of 50 concatenated X-Wing keys (`startKeyId`/`endKeyId`, `nextIndex`) and one bundle per device (identity key, signed pre-key, ML-DSA-65 `signatureV2`) |
| `RefreshToken` | rotating refresh tokens with `familyId`, `jti`, `replacedById` chain, `revokedAt`, bucketed `lastUsedAt` |
| `SessionKey` | blind-relayed session keys/initiator ciphertexts per `(deviceId, sessionId)`, `issuedByServer` participant proof, optional `expiresAt` |
| `PushSubscription` | sealed endpoint, p256dh/auth, per device; `verifiedAt` is set only after the challenge push is echoed back, unverified rows expire in 24 h |
| `Conversation` | `messageSeq` atomic counter, bucketed `createdAt`/`updatedAt`; 1:1 conversations have no group row |
| `GroupState` | group-only: `encryptedMetadata`, `authSecret`, `groupEpoch`, `groupTokenExpiresAt`, `epochRotatedAt`, `adminSecretHash` (NULL = fail-closed, no admin ops) |
| `MessageRequest` | accept-before-deliver state for 1:1 first contact (`PENDING`/`ACCEPTED`/`DECLINED`) per `(conversationId, userId)` |
| `UserHiddenConversation` | per-user conversation visibility/membership (`tokenHash`, `tokenEpoch`, `readerTag`, `verifiedByTarget`, `expiresAt`) for Opaque Mailbox |
| `MailboxItem` | opaque sealed-sender mailbox (`recipientTag`, `kind`, NYX-SS1 `payload`, `createdAtBucket`, `expiresAt`, `seq`; no conversation/sender/user columns; 7-day TTL) |
| `MailboxCredential` | per-tag delivery capability (`tokenHash` unique, `tag`, `epoch`, `expiresAt`, sealed `pushSubscription`; no `userId`/FK; 24 h TTL) |
| `MailboxGrant` | opaque credential-issuance grant (`tokenHash` unique of the derived grant token, `expiresAt`; no tag, `userId`, conversation or FK; 24 h TTL, renewed by `POST /api/mailbox/grant` with the grant token) |
| `Story` | sealed `authorTag`, `encryptedPayload`, optional `mediaObjectKey`, coarse `createdAt` + 24 h expiry |
| `UploadedObject` | R2 ownership ledger (`ownerTag`, `objectKey` unique, `folder`, `deleteAt` NULL = permanent) |
| `DeletedAccount` | reserved `usernameHash` tombstone after deletion (retention via `expiresAt`) |
| `Authenticator` | WebAuthn credentials |
| `BlockedUser` | block list (`blockerTag`/`blockedTag` sealed tags) |
| `Report` | sealed report details + kind, expiry (Discord gets only opaque id/kind/time) |

## 9.3 Indexes

Notable indexes:

- `SessionKey`: `[deviceId, sessionId]` unique, `[conversationId, deviceId, sessionId]`, **`expiresAt`**.
- `RefreshToken`: `jti`/`familyId`/`expiresAt`/`deviceId`/`revokedAt` indexes, `replacedById` unique.
- `UserHiddenConversation`: `[userId, conversationId]` unique, `tokenHash` unique, `readerTag` unique, `conversationId`.
- `MailboxItem`: `[recipientTag, seq]`, `expiresAt`.
- `MailboxCredential`: `tokenHash` unique, `tag`, `expiresAt`.
- `MailboxGrant`: `tokenHash` unique, `expiresAt`.
- `UserHiddenConversation.mailboxGrantHash`: unique hash of the membership's grant token; `POST /api/mailbox/grant` looks up only this opaque hash so revocation needs no account lookup.
- `UploadedObject`: `ownerTag`, `createdAt`, `deleteAt`.
- `Report`: `createdAt`, `expiresAt`, `reporterSealed`, `reportedSealed`.
- `User`: `createdAt`, `[autoDestructDays, lastActiveDay]`.

## 9.4 At-rest data (server side)

Everything user-generated is opaque: `MailboxItem.payload` (sealed sender envelope), `Conversation`/`GroupState.encryptedMetadata`, `User.encryptedProfile`, `Story.encryptedPayload`, sealed report details, sealed device names and sealed push subscriptions. Identity-shaped values used for lookup/routing (`userId` in sealed tables, `usernameHash`, block/story tags, credential tokens) are sealed or peppered hashes (`ENC2:` via `utils/atRestSecrets.ts`). Only hashes, opaque IDs, bucketed timestamps, and public keys are readable server-side. View-once recipient state and presence live in Redis, not DB rows.

## 9.5 Sweepers & retention

- Mailbox items: `expiresAt` (client-set TTL, up to 14 days), deleted by the daily cleanup; local encrypted SQLite keeps older chat history.
- Mailbox credentials and grants: 24 h TTL; expired rows are deleted by the daily cleanup.
- Old `Message`, `ReceiptBatch` and `MessageType` tables were dropped at the Phase 8G cutover.
- Session keys: daily sweep (expired or older than 30 days). PreKey pages/bundles are replaced on rotation; there is no separate OTPK expiry job.
- Blobs in R2 are **blind** (server can't read keys). Expiring uploads (disappearing messages, view-once, burner) carry an expiry in the `UploadedObject.deleteAt` ledger column; the daily sweeper deletes the object first, then the row. Uploads without an expiry (avatars, group images, normal attachments) have `deleteAt = NULL` and are owned by the account-purge path, so **do not configure a blanket bucket-wide age rule** — it would delete live avatars and attachments. Any lifecycle rule must be scoped to an explicit prefix with its own product policy; never apply one to `avatars/`, `groups/`, or permanent `attachments/`.
- Other daily cleanup steps: expired/revoked refresh tokens (revoked kept 7 days), dead-man's-switch accounts, reports, username tombstones, unverified push subscriptions (24 h), expired membership rows, stories + R2 objects, expired uploaded objects (max 1000/run).

## 9.6 Backup (prod VPS)

- Cron `15 3 * * *` runs `/root/backup-nyx-db.sh` (operator script on the VPS, not in the repo): `pg_dump -Fc` → `/root/backups/nyx_<date>.dump`, 7-day retention.
- Restore: `pg_restore -h 127.0.0.1 -U nyx -d nyx_app --clean --if-exists /root/backups/nyx_<date>.dump`. Password lives in `/root/.nyx_db_pass` (0600).

## 9.7 Schema changes checklist

1. Edit `server/prisma/schema.prisma`.
2. `npx prisma generate` (always — clients embed the schema).
3. `PRISMA_USER_CONSENT_FOR_DANGEROUS_AI_ACTION="…" npx prisma db push` against a local DB first.
4. Ship: CI `prisma db push` (ephemeral DB) + VPS deploy script `prisma db push` (prod, guarded by consent env).
5. Update `docs/09-database.md` and regenerate `server/prisma/migrations/0_init/migration.sql` if you want the baseline refreshed.
