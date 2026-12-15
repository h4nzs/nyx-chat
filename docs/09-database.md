# 09 — Database

## 9.1 Overview

- PostgreSQL (17 in prod), accessed exclusively through Prisma 7 with `@prisma/adapter-pg` (`server/src/lib/prisma.ts`).
- **Migration flow: `prisma db push`** (no `migrate deploy`). `prisma.config.ts` resolves `DIRECT_URL || DATABASE_URL` (dotenv).
- `server/prisma/migrations/0_init/` is a baseline SQL snapshot for history; deployments apply schema via `prisma db push` in CI and on the VPS.

## 9.2 Schema (18 tables)

```mermaid
erDiagram
    User ||--o{ Device : has
    User ||--o{ Story : creates
    User ||--o{ Authenticator : owns
    User ||--o{ BlockedUser : blocks
    User ||--o{ UserHiddenConversation : hides
    Message ||--o{ ReceiptBatch : "opaque batches"
    Device ||--o{ PreKeyPage : holds
    Device ||--|{ PreKeyBundle : owns
    Device ||--o{ RefreshToken : mints
    Device ||--o{ PushSubscription : registers
    Device ||--o{ SessionKey : stores
    Conversation ||--o{ Message : contains
    Conversation ||--o{ SessionKey : has
    Conversation ||--o{ UserHiddenConversation : hidden_by
    Message }o--|| User : sender
```

| Table | Purpose |
|---|---|
| `User` | usernameHash, passwordHash, encryptedProfile blob, verified (anti-spam tier), auto-destruct, ban state |
| `Device` | per-device identity/public keys (X25519 + ML-KEM + Ed25519), fingerprint + installationId anchors |
| `PreKeyPage` / `PreKeyBundle` | PQX3DH key material (blind); one row per 50-key page, ids implicit |
| `RefreshToken` | rotating refresh tokens with `familyId` reuse detection |
| `SessionKey` | blind-relayed session keys (initiator ciphertexts) |
| `PushSubscription` | Web Push endpoints per device; `verifiedAt` is set only after the one-time challenge push is echoed back over the transport, and unverified rows expire in 24 h (docs/44 G) |
| `Conversation` | `id`, `messageSeq`, coarse `createdAt`/`updatedAt`, and an optional `GroupState` row. A 1:1 conversation has no group row (docs/44 J1) |
| `GroupState` | `encryptedMetadata` blob, `authSecret` (blind auth for group ops), `groupEpoch`, `groupTokenExpiresAt`, `epochRotatedAt`, `adminSecretHash` (SHA-256 hex of the admin capability token; nullable in schema, but group creation rejects a missing hash and a NULL value is fail-closed — no admin op possible) |
| `Message` | store-and-forward ciphertext (≤14 days), `deleteSecret`, view-once flags |
| `ReceiptBatch` | one encrypted acknowledgement batch per reader (`readerTag` = HMAC per conversation, ciphertext sealed with the group key or 1:1 session key, 14-day TTL; docs/44 A) |
| `UserHiddenConversation` | per-user conversation visibility (Opaque Mailbox discovery) |
| `GroupMailboxItem` | mailbox envelope group key (`kind` KEY_REQUEST/KEY_ENVELOPE/META/COVER, `tag` = HMAC recipient token, TTL 7 days; docs/37 §37.3.2) |
| `Story` | encrypted story blobs with expiry |
| `User.encryptedContactBundle` | one opaque blob per user — backup of client's encrypted contacts list (server cannot read); version = body hash for conditional fetch |
| `Authenticator` | WebAuthn credentials |
| `BlockedUser` | block lists |

## 9.3 Indexes

Notable indexes:

- `Message`: `[conversationId, createdAt DESC]`, `senderId`, `sessionId`, `createdAt`, `repliedToId`, **`expiresAt`** (sweeper).
- `SessionKey`: `[conversationId, deviceId, sessionId]` unique + **`expiresAt`**.
- `RefreshToken`: `jti` unique, `familyId`, `expiresAt`, `deviceId`, `revokedAt`.
- `UserHiddenConversation`: `[userId, conversationId]` unique.

## 9.4 At-rest data (server side)

Everything user-generated is opaque: `Message.content`, `Conversation.encryptedMetadata`, `User.encryptedProfile`, `Story.encryptedPayload`. Only hashes, opaque IDs, timestamps, and public keys are readable server-side.

## 9.5 Sweepers & retention

- Messages: hard expiry at `expiresAt` or 14 days, whichever comes first (minute sweep, notified to clients).
- Blobs in R2 are **blind** (server can't read keys). Expiring uploads (disappearing messages, view-once, burner) carry an expiry in the `UploadedObject.deleteAt` ledger column; the daily sweeper deletes the object first, then the row. Uploads without an expiry (avatars, group images, normal attachments) have `deleteAt = NULL` and are owned by the account-purge path, so **do not configure a blanket bucket-wide age rule** — it would delete live avatars and attachments. Any lifecycle rule must be scoped to an explicit prefix with its own product policy; never apply one to `avatars/`, `groups/`, or permanent `attachments/`.
- Session keys / OTPKs: daily sweep.

## 9.6 Backup (prod VPS)

- Cron `15 3 * * *` runs `/root/backup-nyx-db.sh`: `pg_dump -Fc` → `/root/backups/nyx_<date>.dump`, 7-day retention.
- Restore: `pg_restore -h 127.0.0.1 -U nyx -d nyx_app <dump>`. Password lives in `/root/.nyx_db_pass` (0600).

## 9.7 Schema changes checklist

1. Edit `server/prisma/schema.prisma`.
2. `npx prisma generate` (always — clients embed the schema).
3. `PRISMA_USER_CONSENT_FOR_DANGEROUS_AI_ACTION="…" npx prisma db push` against a local DB first.
4. Ship: CI `prisma db push` (ephemeral DB) + VPS deploy script `prisma db push` (prod, guarded by consent env).
5. Update `docs/09-database.md` and regenerate `server/prisma/migrations/0_init/migration.sql` if you want the baseline refreshed.
