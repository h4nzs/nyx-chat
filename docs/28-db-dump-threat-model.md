# 28 — Threat Model: DB Dump (to true ZK)

> **Feature status (2026-11-17):** tenant/B2B/embed has been removed — model `Tenant`,
> `User.tenantId`/`externalIdSealed`, `Conversation.tenantId`, `/api/engine`, and
> embed page no longer exists. Part D4 as well as line `Tenant` below are
> historical audit records, not the current state of the code.

> **Status:** AUDIT **COMPLETE** — entire plan (Tier 0–3 + residual) completed
> lands on code. This document now functions as a +threat log
> guardrail, not postponed plans. See §28.5 (status per item), §28.6
> (residuals intentionally left), §28.7 (artefacts & verification) as well as
> §28.8–§28.9 (implementation details).
> Audit baseline: `main` @ `2464f23f` (2026-10-08). Columns/numbers in §28.1–§28.3
> describes the state **before** repairs. Request focus: **extreme privacy —
> what is the worst danger if the database is dumped**, then what still needs to be changed.
>
> The rule this plan should NOT break: frozen crypto formats
> (`ENC1:`, amplop XChaCha `base64url(nonce(24)||ct)`, `ENCRYPT_DATA` array
> number, 8KB padding, transport opcode, tempId scheme). See docs 03/04/05.

## 28.0 Enemy scenarios (to withstand)

| Code | Enemy abilities | Real examples |
|---|---|---|
| **A1** | Read `pg_dump` / leaked disk snapshot / backup. **Read-only**, can't write DB, can't call API. | `/root/backups/` daily backup leaked, VPS snapshot stolen, dump given to vendor/law enforcement |
| **A2** | A1 **+ network/API access** (can use discovered secret to call endpoint) | Leaked dump + attacker has his own account |
| **A3** | Dump **+ write DB** (e.g. compromise DB root credentials) | Mass SQL injection, VPS takeover |
| **A4** | Dump **+ issuer/content private key** | Combination with env leak |

NYX crypto has been designed to be **A1** resistant to *message content* (server only
holds E2EE ciphertext; masterSeed never goes to the server). This document measures
what **still** leaks even though the message content is safe: **social graph, authority secrets,
and temporal metadata.**

## 28.1 Inventory — 17 tables & their roles

> **Update 2026-10-23.** `GroupCredential`, `CredentialIssuerKey`, blind RSA, and
> anonymous issuance removed. References to those models/keys are below
> historical baseline; do not use as operational status.

> **Pre-fix baseline.** Columns called here (e.g. `Device.name`,
> `Device.installationId`, `User.externalId`, `PushSubscription.endpoint`,
> `Conversation.metadata`, `CredentialIssuerKey.privateKeyPkcs8`,
> `RefreshToken.ipAddress`/`userAgent`) has been **changed or deleted** in Tier 0–2
> — see STATUS per finding in §28.3 and status per item in §28.5.

```mermaid
erDiagram
    Tenant ||--o{ User : "tenantId (B2B)"
    Tenant ||--o{ Conversation : "tenantId (B2B)"
    User ||--o{ Device : devices
    User ||--o{ Story : stories
    User ||--o{ Authenticator : authenticators
    User ||--o{ BlockedUser : "blocker / blocked"
    User ||--o{ UserHiddenConversation : "userId (routing-only)"
    Message ||--o{ ReceiptBatch : "readerTag (opaque)"
    Device ||--|{ PreKeyBundle : owns
    Device ||--o{ PreKeyPage : holds
    Device ||--o{ RefreshToken : "mints (ipAddress,userAgent)"
    Device ||--o{ PushSubscription : registers
    Device ||--o{ SessionKey : stores
    Conversation ||--o{ Message : contains
    Conversation ||--o{ SessionKey : has
    Conversation ||--o{ UserHiddenConversation : hidden_by

```

Note: `Message.senderId` is **not** FK (pseudonym for group v2, `NULL` for
1:1). `ReceiptBatch.readerTag` and `UserHiddenConversation.userId` are also not FK
to `User`; both hold a peppered value, not a raw account id (D2).

[docs/44 A] `MessageStatus` is gone: a receipt is one sealed batch per
acknowledgement batch, not one row per message and reader. The server sees an
opaque ciphertext plus a per-conversation tag; it cannot tell which messages a
reader acknowledged.

| Table | Contents | Can the server read it? |
|---|---|---|
| `User` | `usernameHash` (blind index), `passwordHash`, `encryptedProfile`, `encryptedContactBundle`, role/ban/subscription, `lastActiveAt`, `autoDestructDays`, `externalId` | Partial: safe opaque blob; blind index + metadata does not |
| `Tenant` | `name`, `apiKey` (plaintext), `allowedDomains` | Ya (plaintext) |
| `Device` | public keys (X25519/ML-KEM/Ed25519), `fingerprint`, `installationId`, `name` | Yes — device identifier |
| `PreKeyBundle`, `PreKeyPage` | PQX3DH public materials (one page row per 50 OTPKs) | Yes (indeed public) |
| `RefreshToken` | `jti`, `familyId`, `ipAddress`, `userAgent`, `deviceId`, rotation chain | Yes — session metadata |
| `SessionKey` | `encryptedKey`, `initiatorCiphertexts` (masterSeed encrypted) | No (opaque) — but the session graph is visible |
| `PushSubscription` | `endpoint`, `p256dh`, `auth`, `deviceId` | Yes — push device identifier |
| `Conversation` | `id`, `messageSeq`, coarse timestamps; group state is a separate `GroupState` row | 1:1 rows carry no group columns (docs/44 J1) |
| `GroupState` | `encryptedMetadata`, `authSecret` (SHA-256 token), `groupEpoch`, `groupTokenExpiresAt`, `epochRotatedAt`, `adminSecretHash` | Hash/timestamp only; native token does not |
| `Message` | `content` (ciphertext E2EE), `deleteSecret` (plaintext), `senderId` (pseudonym/NULL), `sessionId`, `repliedToId`, `isViewOnce`, `createdAt`, `expiresAt` | Ciphertext does not; secret & metadata yes |
| `ReceiptBatch` | `readerTag` (HMAC per conversation), `ciphertext` (sealed message IDs, status, read time), `createdAt`, `expiresAt` | No — the dump sees only opaque bytes and an unlinkable tag; no per-message reader graph |
| `MessageViewOnceOpen` / `MessageViewOnceRecipient` (removed 2026-12-09) | no Postgres rows any more; Redis holds `viewonce:{id}:recipients` / `:opened` sets of **per-conversation HMAC tags** with a TTL (docs/44 §44.7) | No — without the pepper the tags are unlinkable, and a dump has no reader graph at all |
| `UserHiddenConversation` | `userId` (sealed, routing-only), `tokenHash`, `tokenEpoch`, `expiresAt` | Yes — group membership (native token no) |
| `GroupCredential` (historical; model removed 2026-10-23) | `serial` (64-hex), `conversationId`, `keyVersion` | Yes — anonymous |
| `CredentialIssuerKey` (historical; model removed 2026-10-23) | `publicKeyJwk`, **`privateKeyPkcs8` (PLAINTEXT)** | Yes — **root of trust** |
| `Authenticator` | `credentialID`, `credentialPublicKey`, `counter`, `transports`, `credentialDeviceType` | Yes — devices/biometrics |
| `BlockedUser` | `blockerId`, `blockedId` | Yes — explicit social edge |
| `Story` | `senderId` (FK!), `encryptedPayload`, `expiresAt` | Author↔story visible |

## 28.2 What can be reconstructed from a dump (A1)

What **can't** be: message/story/profile contents, private keys, session keys (encrypted
masterSeed), contacts (opaque bundle).

What **can** — here are the dangers, ranked from worst:

1. **Full social graph 1:1 and groups.** Not from `senderId` (already `NULL`/pseudonym),
   but from `UserHiddenConversation.userId` + `Message.conversationId`. Results:
   "A and B have a conversation", "C is in group G". Since [docs/44 A] the dump
   no longer answers **who read what message, when**: a `ReceiptBatch` is opaque
   and its tag is unlinkable without the pepper.
2. **Device & session map.** `Device` (device name, fingerprint, installationId),
   `RefreshToken` (IP hash, userAgent, rotation chain), `PushSubscription`
(`endpoint` FCM/APNs), `Authenticator`. → one human = N devices, with
   clear-cookie-resistant identifier.
3. **Time pattern/traffic analysis.** `Message.createdAt` (+ `expiresAt`,
   `isViewOnce`, `repliedToId`, `sessionId`), `Device/User.lastActiveAt`,
   `Authenticator.counter`.
→ who is active when, who replies to whom, reply speed, when the group is busy.
4. **Secret authority (can be used immediately if A2):** `CredentialIssuerKey.privateKeyPkcs8`,
   `GroupState.authSecret`, `Message.deleteSecret`, `Tenant.apiKey`.
5. **Deanonymisasi identifier:** `usernameHash`, IP-hash, `Device.fingerprint`
(all **keyless** hashes over low-entropy input → reversible).

> **After Tier 0–3:** the five points above have been closed or narrowed down —
> details per finding in §28.3. Those that are **intentionally** left out (e.g. conversation graphs,
> `Conversation.isGroup`, `Authenticator.counter`, `PushSubscription.p256dh`/`auth`)
> listed explicitly in §28.6.

## 28.3 Findings

Severity: **CRITICAL** (immediately opens access / fakes identity), **HIGH**
(directed deanonymization / graph), **MEDIUM** (metadata & correlation), **LOW**
(graph without identity / public material).

### D1 — CRITICAL: the group issuer private key is in the DB
`CredentialIssuerKey.privateKeyPkcs8` is stored plaintext in column DB
(`server/prisma/schema.prisma`, model `CredentialIssuerKey`; komentar: "prod:
encrypted backup"). Credential presentation = issuer + signature verification
registered serial for conversation (`server/src/lib/groupCredentials.ts:132-160`),
and serial committed by the client (`server/src/routes/conversations.ts:110-128`).

**Worst danger:** dump holders can fake credentials for any group;
with A3 (write DB) or A2 (own account + commit serial) → **enter group without
invited / claimed to be a member**. This is the only item that *directly*
breaking group privacy guarantees — not just information leaks.
**Target:** private key out of DB (env/KMS/file 0600), column deleted after migration.
**STATUS: COMPLETE (Tier 0.1).** `privateKeyPkcs8` **removed** from schema; key
private read from env `GROUP_ISSUER_KEY_PKCS8` (dev: file `.nyx-issuer-key` 0600,
gitignored), mismatch env↔DB = fail fast, production without env = fail-closed.
Guard: `tests/schemaPrivacy.test.ts` (D1).

### D2 — CRITICAL: deletion of `senderId` has not removed the 1:1 edge
`Message.senderId` is `NULL` for 1:1 and pseudonym for group v2 — correct.
But:
- `MessageStatus.userId` keeps **original userId** for 1:1: `persistedReaderId = msg.conversation.isGroup && readerPseudonym ? readerPseudonym : userId`
(`server/src/network/realtimeHandlers.ts:816`, upsert at `:824`).
- `UserHiddenConversation.userId` stores the **original userId** of each member
  send token: `server/src/routes/messages.ts:237-241`,
  `server/src/routes/conversations.ts:365-369`, `server/src/network/realtimeHandlers.ts:300-304`.

**Worst danger:** dump gives a complete "A↔B" graph (who is the opposite person
who, when the message was read) — so the privacy effect = equal before anonymization
`senderId`. For "real ZK", **1:1 receipt reciprocity must be blinded
also**, and `UserHiddenConversation.userId` should stop saving the real identity.
**STATUS: COMPLETE (Tier 1.1 + 1.2 + 1.5).** Since [docs/44 A] the receipt row
is a `ReceiptBatch` whose only identity column is `readerTag`
(`conversationScopedTag`, HMAC per-conversation — not a real userId and **not**
a value from clients), and its ciphertext carries no reader identity at all
(docs/44 §44.13 item 3); `UserHiddenConversation.userId` is now routing identity
**sealed** which is only opened by the server for internal routing. Guards:
`tests/schemaPrivacy.test.ts` (D2), `tests/routingIdentity.test.ts` (9).
The remaining residuals are: graph `Conversation` + `Message.conversationId`
alone (§28.6).

**RUNTIME BUG DISCOVERED WHILE E2E MANUAL (2026-10-09) — closed.**
Prisma relation `UserHiddenConversation.user` (FK `UserHiddenConversation_userId_fkey`
→ `User.id`) **lags** when the column is changed to a sealed value. As a result
any membership `create` failed `P2003 ForeignKeyConstraintViolation` — closed
by `try/catch` + `console.warn` so group membership is never recorded
with no visible errors in the UI (this finding pattern only appears in the server logs).
Fix: FK relation removed from `schema.prisma` (column remains sealed),
cleanup when account is deleted / dead man's switch is moved to
`purgeSealedUserRows` (now also deletes the membership row). Verification: schema
scratch result `prisma db push` received a membership insert with a sealed userId,
whereas the old schema rejected it with `23503` — plus an additional guard at
`schemaPrivacy.test.ts` (D2) which prohibits FK `@relation(fields: [userId])` and
demands explicit cleanup. **Migration note:** `prisma db push` is mandatory
run once on any DB that still uses the old schema.

### D3 — HIGH: plaintext authority secret (authSecret & deleteSecret)
- `GroupState.authSecret` = `crypto.randomBytes(32).toString('hex')`, plaintext
(`server/src/routes/conversations.ts:299`), used as a bearer token for
  group operations (`:145`, `:403`, `:431`, `:477`, `:503`).
- `Message.deleteSecret` plaintext (`server/src/network/realtimeHandlers.ts:254`),
authorized with `safeEqualStrings` (`server/src/routes/messages.ts:268-278`).

**Worst danger (A2):** join in talking in any group, delete/unsend messages
belonging to others (integrity + availability). Note: `adminSecretHash` **done
true** (SHA-256 from 256-bit token, cannot be brute-forced from dump) — pattern
the same should be used for `authSecret`/`deleteSecret`
(**hash in DB, client keeps original token**).
**STATUS: COMPLETE (Tier 0.6).** Both now have SHA-256 hash (`hashCredentialToken`)
and compared dual-mode (`credentialTokenMatches`) so the legacy line
plaintext still works. Guard: `tests/schemaPrivacy.test.ts` (D3/D4).

### D4 — HIGH (SUPERSEDED 2026-11-17): `Tenant.apiKey` plaintext + B2B identity
`apiKey` plaintext + `Tenant.allowedDomains` + `User.externalId` +
`Conversation.metadata` (tenant-free JSON, `server/src/routes/engine.ts:99`).
**Worst danger:** dump = full B2B API access (mint user, create room, eject
tokenized iframe URLs) and deanonymization of B2B customers via precise `externalId`
their true identity. `metadata` can contain any plaintext written by the tenant.
**STATUS: COMPLETE.** `apiKey` → sealed (Tier 0.5). `User.externalId` →
`externalIdSealed` (Tier 1.5, deterministic seal; unique is fixed
`[tenantId, externalIdSealed]`, original value is unsealed when returned to tenant).
`Conversation.metadata` **REDACTED** (write-only: server never reads it, so
seal is not necessary — the dump can no longer contain the plaintext entrusted by the tenant).
Guard: `schemaPrivacy.test.ts` (D4/D9/D10 residual + D11 residual).

### D5 — HIGH: reversible "IP hash" + `userAgent` plaintext
```ts
// server/src/routes/auth.ts:82 (also :510, engine.ts:44; compare sessions.ts:61)
sodium.to_hex(sodium.crypto_generichash(32, Buffer.from(rawIp), null)).substring(0, 16)
```
Hash **no key** (BLAKE2b key `null`) over low-entropy input, then truncate
8 bytes. IPv4 only 2³² possibilities → full enumeration is practical. `userAgent` is saved
**plaintext** (`auth.ts:108`, `engine.ts:48`).
**Worst danger:** dump + data ASN/geo = "who is connecting from which network",
cross-account tracking (cafe IP = multiple users), and precise OS/browser fingerprinting.
**STATUS: COMPLETE (Tier 0.3).** Columns `RefreshToken.ipAddress` & `userAgent`
**removed** from schema and all write paths; Register a session using `Device.name`
(ter-seal) + flag `isCurrent`. Guard: `tests/schemaPrivacy.test.ts` (D5).

### D6 — HIGH: `usernameHash` reversible (Argon2id static salt, public params)
```ts
// web/src/workers/crypto.worker.ts:1318-1328
const SALT = new TextEncoder().encode("NYX_BLIND_IDX_V1");
argon2id({ password: username.toLowerCase(), salt: SALT, ...ARGON_INDEX_CONFIG })
// ARGON_INDEX_CONFIG: memorySize 64 MB, iterations 3, parallelism 1 (lines 54-60)
```
Salt **static** + parameters are in client bundle (public) ⇒ one rainbow table
applies globally to all deployments. Low human username entropy ⇒ dump
plus username dictionary → deanonymization. `usernameHash` is also circulating on the link
invitation (`/u/<usernameHash>` — built `buildUsernameLink` in
`web/src/utils/usernameLink.ts`, used `ShareProfileModal`; old link
`/connect?u=…` remains accepted as a reader).

**Signal Reference (checked against the Signal sources):** plaintext username **never**
saved; the server stores `username_hash` 32 bytes and proves knowledge
username with **ZK proof** (`Signal-Server/.../util/UsernameHashZkProofVerifier.java`,
`libsignal` `Username.verifyProof`). The hash contains a random component
(nickname+discriminator) so that no dictionary penetrates it.

**NYX minimal fix without changing UX:** give **pepper server-side**
(`HMAC(pepper, argonHash)` on save & lookup, pepper in env — **not** in DB).
Clients don't need to change; without pepper, dump can't build rainbow table.
(Migration: dual read — match legacy, then rewrite line on login.)
**STATUS: COMPLETE (Tier 0.2).** Register holds `HMAC(pepper, argonKlien)`;
login/recovery-verify/register-check/user search using candidates
`[peppered, submitted value]` so the echoed client & hash-ID remains
works (not legacy row tolerance). Guards:
`tests/usernameBlindIndex.test.ts` (5) + `tests/schemaPrivacy.test.ts` (D6/D7).

### D7 — HIGH: `Device.fingerprint` = stable device pseudo-identifier
```ts
// web/src/utils/fingerprint.ts:11-31
signals = [userAgent, language, timezoneOffset, colorDepth, screenWxH,
           hardwareConcurrency, deviceMemory, maxTouchPoints, availWxH].join('|')
// SHA-256 keyless → hex (djb2 fallback if crypto.subtle is blocked)
```
Stored in `Device.fingerprint` + `Device.installationId` (`server/src/routes/auth.ts:224-225`,
`:315-316`; `routes/users.ts:362-363`) and used for binding login attempts (`auth.ts:346-355`).
**Worst danger:** this column is **device fingerprint**, not a secret — A1 can match "same
device" across accounts, and because its input is low-entropy, The hash is also reversible
(UA/screen combination enumeration). This is a direct contradiction with the narrative "the
server doesn't recognize your device". **STATUS: COMPLETE (Tier 0.4 + 1.5).**
`Device.fingerprint` saved `HMAC(pepper, fingerprint)` (deterministic for hardware-binding);
`Device.name` → `nameSealed`, `Device.installationId` → `installationTag`. Guard:
`tests/schemaPrivacy.test.ts` (D6/D7 + residual D4/D9/D10).

### D8 — MEDIUM: `Story.senderId` is the original FK
`server/src/routes/stories.ts:57-63` (`senderId: userId`), TTL 24 hours +
sweeper (`server/src/jobs/systemSweeper.ts:92`).
**Dangers:** "who made the story when" without needing to open the content; with D2, stories
Complete the activity graph. Token patterns (such as groups) have not been used here.
**STATUS: COMPLETE (Tier 1.3).** `senderId`/FK removed; `Story.authorTag` =
`sealAtRest(userId)` (deterministic, unlinkable without pepper). Guards:
`tests/storyBlockPrivacy.test.ts`.

### D9 — MEDIUM: `BlockedUser` = explicit social edge
`(blockerId, blockedId)` unique. **Danger:** privacy/relationship list —
It's precisely the graph that most people want to hide. Can be replaced by token pairs
unrelated (HMAC with pepper + salt per relation).
**STATUS: COMPLETE (Tier 1.4).** Both FKs removed; pair saved
`(blockerTag, blockedTag)` = `sealAtRest` with `@@unique([blockerTag, blockedTag])`.
Guard: `tests/storyBlockPrivacy.test.ts`.

### D10 — MEDIUM: `PushSubscription`
Unique `endpoint` + `p256dh`/`auth` per `Device`. **Danger:** device identifier
FCM/APNs (device serial numbers), and if the VAPID private key is also leaked (env),
an attacker could send a push that appears to originate from NYX. Endpoints too
allows cross-account device tracking.
**STATUS: COMPLETE (Tier 1.5, residual).** `endpoint` → `endpointSealed`
(deterministic seal, `@unique`); opened ONLY when `sendPushNotification`.
`p256dh`/`auth` fixed (per-device public key material, not identifier).
Sealing hides the endpoint but does not prove who can receive there, so since
docs/44 G a row is used only after it answers a one-time challenge push
(`verifiedAt`); unverified rows expire in 24 h. Guard: `schemaPrivacy.test.ts`
(D4/D9/D10 residual) and `pushChallenge.test.ts` (G).

### D11 — MEDIUM: temporal/quantitative metadata
`Message.createdAt/expiresAt/isViewOnce/sessionId/repliedToId`,
`Conversation.createdAt/isGroup`, `Device/User.lastActiveAt`,
`Authenticator.counter`, `cuid()` time-ordered ids. **Danger:**
high class traffic analysis (who is active, who replies quickly, which groups are busy, when
they stop), plus `isGroup` classifies conversations without opening the contents. 8KB
padding protects **message size on the wire**, not pattern temporal in DB. **STATUS:
COMPLETE (Tier 2 B1–B5 + residual 2.2/2.4).** `createdAt`/`expiresAt` (15 min cut),
`ReceiptBatch.createdAt`/`expiresAt` (15 min), `User.lastActiveDay` (day), `Device.lastActiveAt` (15
min); move sequence to `Message.seq`; all PKs `cuid()` → `uuid()`; `repliedToId` sealed;
`PreKeyPage` stores no timestamp at all (paged OTPK store). `Authenticator.counter` is RETAINED knowingly (WebAuthn
clone detection) — see §28.9.

### D12 — LOW/NOTE: `GroupCredential.serial` (historical)
**STATUS: DELETED 2026-10-23** along with model and RSA blind code. This note
retained as a reference when the credential is turned on again: serial is
proof of bearer membership, so never log in.

### D13 — LOW: public key material
`PreKeyBundle`/`PreKeyPage` is indeed public; `SessionKey.encryptedKey`/
`initiatorCiphertexts` is masterSeed encrypted (server cannot read). What's left
just graph "device X has a session in conversation C" — worth noting, not a priority.

### D14 — MEDIUM (not a DB, but a dump/leak): Redis
- `online_users` = SET contains **original userId**, and a complete list
  **broadcast to every connected user** (`type:'bulk'`,
  `server/src/network/realtimeHandlers.ts:328-341`; cleanup in
  `redisBridge.ts:270-274`). This means **every NYX client can harvest online rosters
  entire platform** — it's a presence graph, and it doesn't need a dump at all.
- `linking_token:<t>` = `{userId, deviceId}` 300s, `active_device:<userId>`,
`cache:keys:*`, key rate-limit. Redis persistent (AOF in roadmap 27.1) = artifact
  setara DB.

**STATUS: COMPLETE (Tier 0.7 + 1.5).** Two separate changes:
1. **Redis no longer loads original userId** (`server/src/utils/redisIdentity.ts`):
   `identityTag(userId) = HMAC(pepper, "redis:v1:"+userId)` for SET membership
   (`online_users`) & key suffix (`active_device:*`, `cache:keys:*`,
   `rate_limit:*`); `sealIdentity(userId)` = `sealAtRest`
(deterministic, recoverable) for the SET member used as the target
   send (`burner:room:*`) and value `linking_token:*`. Readers use form
   sealed only (plaintext tolerance removed 2026-10). `is_migrating:*`,
   `migration_owner:*`, and `migration:room:*` also disappeared along with the transfer flow
   Device QR (2026-10-29).
2. **Presence is no longer account-scoped** (2026-12 follow-up, docs/44 §44.16.8):
   no `online_users` set and no presence socket event. A conversation-token long
   poll stores a 45 s lease under `nyx:presence:online:<conversationId>` whose
   members are opaque `readerTag`s; `join`/`leave`/`typing` carry only that tag and
   are fanned out through Redis pub/sub. The local tag→userId map is returned
   once by the authenticated GET and never enters Redis. `presenceSubscriptions.ts`
   and `presencePeers.ts` were removed.
Guard: `tests/redisIdentity.test.ts` + `tests/conversationPresence.test.ts` +
`tests/presenceHub.test.ts`.

**[2026-10-16, verify `docs/10` WS-H] Redis also doesn't load
**client address** again.** The audit found two places that escaped this rule:
key limiter `express-rate-limit` (`rl:general:<ip>`, `rl:auth:<ip>`,
`rl:upload:<ip>`, TTL 15 min–1 hour) stores the raw address, and counter
`/pow/challenge` stores `blake2b` **no key** from truncated identity 16
hex (`pow:ip` — IPv4 space is only 2^32, so can be enumerated from snapshot).
Both are now pepper-HMAC tags (`utils/clientIp.ts` `clientIpTag`,
`utils/powIdentity.ts` `powRateKey`); IPv6 normalization remains from
`ipKeyGenerator`, so the restriction semantics have not changed. Guards:
`tests/ipKey.test.ts` + `tests/powIdentity.test.ts`. Checklist ops: `docs/10`
§10.16.

**Intentional product change:** online status is now lazy — requires request
per-contact, not automatic for everyone (contrast with Signal, which even
does not expose 'online/last seen' presence at all).

## 28.4 What is already true — do not regress it

- `Message.senderId` `NULL` (1:1 / sealed sender) & pseudonym (group v2/T1) — and
  `userId` **TER-SEAL** for legacy fallback (Tier 4, 2026-10-09).
- Token-first membership (unique `UserHiddenConversation.tokenHash`, required
  client-issued, epoch + TTL) — discovery = token ownership.
- `GroupState.adminSecretHash` = hash of the 256-bit token (correct pattern).
- Message/story/profile/contact content = opaque (E2EE); `passwordHash` Argon2id
  per-user salt; `SessionKey` encrypted with masterSeed.
- TTL: default messages 14 days, stories 24 hours, sweepers running.
- `GroupCredential` does not store identity.

## 28.5 Tiered plan

Each tier stands alone and can be committed separately.

### Tier 0 — operability & confidentiality (no client protocol changes)
| # | Change | Acceptance |
|---|---|---|
| 0.1 (historical; credential deleted 2026-10-23) | ~~Move `CredentialIssuerKey.privateKeyPkcs8` to env (`GROUP_ISSUER_KEY_PKCS8`) / file 0600; read env first, fallback columns during transition; migration + `ALTER TABLE ... DROP COLUMN` after safe (db push)~~ | Not applicable; credential models and features have been removed. |
| 0.2 | Pepper server-side for blind index: save `HMAC(USERNAME_INDEX_PEPPER, clientHash)`; lookup using pepper value; dual-read legacy then upgrade line | old user login is still successful (test); dump without pepper can't build rainbow table |
| 0.3 | Stop saving `RefreshToken.ipAddress` + `userAgent` (or just `HMAC(pepper, ip)`); show current session from token, not from IP comparison | `sessions.ts` still marks the active session; no IP plaintext/hash-without-key field |
| 0.4 | `Device.fingerprint` → `HMAC(pepper, fingerprint)` (keep deterministic for bindings) or delete column; raw values ​​never persist | old device login still passes (test); dump does not load device fingerprint |
| 0.5 | `Tenant.apiKey` → `apiKeyHash` (SHA-256, show once when created); document plaintext bans in `Conversation.metadata` | engine/embed still running (test tenantAuth) |
| 0.6 | Delete `deleteSecret` plaintext → keep `deleteSecretHash` (SHA-256); `authSecret` → `authSecretHash` | unsend/delete group & group operations still pass parity test |
| 0.7 | Stop full `online_users` broadcast; presence so per-contact/query (see 1.4) | no more SET containing all userIds; customized realtime test |

Tier 0 risk: low — all changes **server-side**, client unchanged
(except 0.6 if the client sends secret plaintext: it is still sent, the server hashes it).

### Tier 1 — structural linkability (touching payload/client contracts)
| # | Change | Risk note |
|---|---|---|
| 1.1 | Receipt 1:1 blinded: client sends receipt token (pseudonym) for `MessageStatus.userId`; fixed notification via `targetRecipient` | Need web+server+docs synchronization; `mark_as_read`/`view_once` follow this path |
| 1.2 | `UserHiddenConversation.userId` → `routeTag` opaque (e.g. `HMAC(pepper, conversationId‖userId)`) or removed; first audit all readers of this column (push, sweeper, listing) | Mandatory usage audit; "my conversation" listing is already token based |
| 1.3 ✅ | `Story.authorTag` (sealed) | **Landing.** FK `senderId`/`sender` removed; the author saved `authorTag` (deterministic seal). Fixed endpoints: create & list using tags (deterministic lookup), `GET /:id` opens tag → check blocklist, delete verifies ownership via tag (legacy rows can still be deleted). Client response **unchanged**: mapper whitelist `toClientStory` sends original `senderId` server resolve results — and **never** sends `authorTag` (the same sealed value is also used in other fields; leak = dump can be mapped to user). Test: `tests/storyBlockPrivacy.test.ts` |
| 1.4 ✅ | `BlockedUser(blockerTag, blockedTag)` | **Land.** Columns `blockerId`/`blockedId` + both FK relations are deleted; pairs are stored as sealed tags with `@@unique([blockerTag, blockedTag])` (idempotent) and indexes per side. Block/unblock & gating stories using tag pairs; `GET /me/blocked` opens tag → still returns `{id, encryptedProfile, isVerified}[]` (client contract intact). Since the FK cascade is missing, account deletion (`users.ts`) and dead man's switch (`systemSweeper`) call `purgeSealedUserRows` |
| 1.5 (superseded 2026-12 by token-scoped REST presence) | **Landing.** Two parts: (a) the identity in Redis is no longer the original userId (`utils/redisIdentity.ts` — tag for SET/key, seal for routed member); (b) presence **lazy/opt-in** (`utils/presenceSubscriptions.ts`): `presence:subscribe` for currently displayed contact, server validates via peer list (`collectPresencePeers`), join/leave only to watcher, in-memory registry. Tier 1.5 residuals that are also closed: `Device.name` → `nameSealed`, `Device.installationId` → `installationTag` (HMAC), `User.externalId` → `externalIdSealed`, `PushSubscription.endpoint` → `endpointSealed`, `Conversation.metadata` are removed. Guard: `tests/redisIdentity.test.ts` (7), `tests/presencePeers.test.ts` (6, updated), `tests/schemaPrivacy.test.ts` (D4/D9/D10 + D11 residual) | **Deliberate product changes** (lazy presence). New client event: `presence:subscribe` / `presence:sync` (`packages/shared/src/socket.ts`) |

### Tier 2 — metadata/temporal
- 2.1 ✅ Bucketing time: `Message.createdAt`/`expiresAt` (15 min), `MessageStatus.updatedAt`,
  `User.lastActiveDay` (day), `Device.lastActiveAt` (15 min); `Message.seq` replaces
  sequence role createdAt. See §28.9 (B1–B5).
- 2.2 ✅ `Message.repliedToId` saved **TER-SEAL** (`sealAtRest`, deterministic XChaCha);
opened during read (`resolveRepliedToId`). Mapper accidentally left `repliedToId` blank
  so that the sealed value is never leaked to the client; the read caller repopulates it
  with real id. Legacy (plaintext) lines remain readable.
- 2.3 ✅ **Conscious decision: `Authenticator.counter` RETAINED.** WebAuthn uses it
for authenticator clone detection (counter should increase monotonically & be stored). Delete
  or making it rough will turn off cloning protection. Acceptable tradeoff: dump loading
  login counter per authenticator, but not a reversible identifier.
- 2.4 ✅ **No arrival timestamps on prekeys.** `OneTimePreKey` is replaced by
  `PreKeyPage` (docs/44 §44.15): one row per 50-key page, no timestamp column, and a claim is
  a single `UPDATE ... "nextIndex" = "nextIndex" + 1` that deletes the page once exhausted, so
  no history exists. "Oldest first" is the low `startKeyId` order.

### Tier 3 — guardrail & pembuktian

**3.1 ✅ Land:** `server/tests/schemaPrivacy.test.ts` — one suite that
lock findings D1/D2/D3/D4/D5/D6/D7/D10/D11 (plus residuals D4/D9/D10 & D11) in
schema level + storage format + env documentation (**7 tests**). D14
(Redis/presence) is locked by a separate suite: `tests/redisIdentity.test.ts` (7),
`tests/conversationPresence.test.ts` (3), and `tests/presenceHub.test.ts` (2).
Verified with **negative
control**: adds column `ipAddress` back to `RefreshToken` creating a suite
FAILED (exit 1), and after returning it PASSed (exit 0) — so the guardrail
actually captures regression, not just green.

**3.2 ✅ Landing:** dump simulator. Pure analysis logic (no DB) in
`server/src/utils/dumpAudit.ts`: parse section `COPY` from plain `pg_dump`, then
check 11 identity columns + 2 authority secrets against a list of secret values
seeded, plus audit of Redis artifacts (key & member SET). Thin wrapper:
`server/scripts/privacy-dump-audit.ts` — mode live (seed a local DB → `pg_dump --data-only` → audit → cleanup belongs to that run only) and offline mode
(`--dump <file> --secrets <json>`, no DB).
Executed proof: `tests/dumpAudit.test.ts` (9 tests) using **control
negative** — clean dump PASSed, leaked dump (original userId in `MessageStatus.userId`
/`Message.senderId`, plaintext authSecret) FAILED on exactly 4 columns; and CLI
`--dump` is verified end-to-end on the fixture (clean → exit 0, leak → exit 1).
**Not yet run:** live path (requires seeded local Postgres); this route too
need `prisma db push` which is NOT running in this session.

`pnpm --filter nyx-server run privacy:dump-audit` → running live path.

### Tier 4 — sender identity & other at-rest fields (2026-10-09)

Continuation of real dump audits (see §28.7). Maintainer decisions are taken at the session
this; everything **landed** except residuals noted explicitly below.

| # | Findings (evidence in real DB) | Decision | Implementation |
|---|---|---|---|
| 4.1 | `Message.senderId` = **original userId** on 6/30 group messages (fallback `senderPseudonym ?? userId`) | the client's pseudonym is used as is; additionally the userId is stored **TER-SEAL** (`sealAtRest`) and opened in the read path | `utils/senderIdentity.ts` (`senderIdForStorage`, `openSenderId`, `openMessageForClient`); 3 write lanes + 6 read lanes on `realtimeHandlers.ts` (`message:unsend` including authorization, view-once, single & batch receipt, `message:deleted`), `routes/messages.ts` (`GET` catch-up + POST response) |
| 4.2 | Metadata wrapper v2 stores `senderId` = author userId (1 column `Conversation.encryptedMetadata` + 2 rows `METADATA_UPDATED`) | stop writing that field; server **filters** v2 blobs from legacy clients | client: `encryptGroupMetadata` no longer writes `senderId`; server: `utils/groupMetadataBlob.ts` is used in `POST /`, `PUT /:id/details`, and `metadata:updated` (stored + relayed blobs are both clean). Blob v1 is no longer written/read at all (reader v1 removed 2026-10) |
| 4.3 | 19 lines SYSTEM `GROUP_KEY` stores `targetDeviceKey` = **Device.id** plaintext (external analyst report) | device id sealed at-rest, opened during relay/catch-up | `sealSystemContentDeviceKeys` / `openSystemContentDeviceKeys` in `utils/senderIdentity.ts`; `senderDeviceKey`/`senderSigningKeyV2` deliberately **not** sealed (public key that was actually shared with members) |
| 4.4 | 18/89 key Redis embed userId (`rl:story-view`, `rl:contact-bundle`, `rl:powverify`, `otpkq`, `sandbox:newchat`) | all replaced `identityTag()` (HMAC pepper) | `routes/stories.ts` (two-sided), `routes/users.ts`, `routes/auth.ts`, `utils/otpkQuota.ts`, `routes/conversations.ts`. Families that have been safe before are not touched |
| 4.5 | `Conversation.createdAt` full precision (3/3 lines) | cut 15 minutes (B3 parity) | `messageTimeBucket()` in `POST /api/conversations` + `routes/engine.ts` |
| 4.6 | `Message.sessionId` (device↔conversation relationship) plaintext | sealed at-rest, opened while reading | `sealAtRest` in 2 write lanes, `openMessageForClient` in read lane |
| 4.7 | Clients often do not have a pseudonym when sending (the map has not been hydrated) | the client **always** sends pseudonyms for the v2/v3 group | `ensureMyPseudonym()` (hydrate from v2/v3 metadata via `decryptGroupMetadata`) + `resolveSenderIdentityForGroup()`; used in `store/message.ts` (2 paths) and `utils/crypto.ts` (key distribution, message wrapper, `metadata:updated`) |

**Intentional residuals (recorded honestly):**

1. **Group v1 (pre-pseudonym)**: `resolveSenderIdentityForGroup()` still returns
   userId for groups without v2/v3 maps — legacy peers require an identity that can
   resolved to save the group key state (`storeReceivedSessionKey` rejected
   senderId is empty). Column `Message.senderId` remains safe (server seals), but
   The wrapper **inside the E2EE content** still contains the userId until the group is migrated
   to v2 (metadata rotation). Lazy migration is already in place; not forced here.
2. **Payload in-flight key distribution** (`session:new_key`) uses
   `senderPseudonym ?? userId`: this value never persists (not object `data:`
   Prism). [2026-10 purge] userId fallback removed; v1 group is no longer supported.
   Test guard prevents new save paths from using this pattern.
3. **Timing & volume** per conversation remains visible to the server (fundamental limits —
   see §28.3/§26); all that can be done is to rough the column precision, and that's it
   already done (B3 + 4.5).

Tests that lock Tier 4: `tests/senderIdentity.test.ts` **20 tests** (round-trip
seal/open, pseudonym rejection in the form of UUID, metadata sanitizer v2 vs v1,
device key SYSTEM, plus 6 guard wiring) and `web`
`src/lib/__tests__/groupPseudonyms.test.ts` (hydrate, v2 no map, no fallback
userId, guard wrapper without `senderId`).

## 28.6 Maintainer decisions — ALL ANSWERED

1. **Which tier first?** → Tier 0 full, then 1.1–1.5, then Tier 2 (B1–B5 + residual),
   then Tier 3 (3.1 + 3.2). **All tiers have landed.**
2. **Presence (D14/1.5):** → **changed to per-contact/lazy** (UX change
   accepted). See §28.5 Tier 1.5 & finding D14.
3. **`Authenticator.counter` (2.3):** → **DEPRECATED** — WebAuthn uses it
for authenticator cloning detection; wiping/roughing it down is deadly
   that protection. Tradeoff accepted (not reversible identifier).
4. **`Device.fingerprint` (0.4):** → **still used** for anti-spam, saved
   as `HMAC(pepper, fingerprint)` — deterministic for binding, not possible
   reversed from the dump.

Remaining residuals that are **intentionally not covered** (recorded honestly):
`Authenticator.counter`, `Device.userId` (legit FK for session list),
`PushSubscription.p256dh`/`auth` (per-device public key material),
conversation graph itself (`Conversation` + `Message.conversationId` + time
rough, including `Conversation.isGroup` as group classification and
`Conversation.createdAt` is bucketed),
`Message.sessionId` (device↔conversation relationship), and `GroupCredential.serial`
(proof of membership, no ID).

## 28.7 Artifact status

**Update 2026-10-09 (manual E2E bug session):** after manual E2E log audit
(decrypted 1:1 messaging & groups on both sides — see session history), 4 bugs
real runtime discovered and fixed outside the scope of the initial audit:

| Bug | Gejala | Perbaikan |
|---|---|---|
| FK `UserHiddenConversation_userId_fkey` | P2003 silently; group membership was never recorded | FK relation deleted + `purgeSealedUserRows` |
| `identityKey` is shadowed in `routes/keys.ts` | `TypeError: identityKey is not a function`; pre-key cache is NOT invalidated (bundle stale ≤1 hour) | body variable aliased `identityKeyB64` |
| Local sidecar certificate expired | EVERY WebTransport connection refused (`QUIC_TLS_CERTIFICATE_UNKNOWN`) → WebSocket fallback | automatic rotation (DER validation via `x509-parser`) + 6 Rust unit tests |
| Contact store is only seeded when `loadConversations` | New peers/contacts do not appear in picker (create group, story) until reload | `noteDirectMessageContact` (message path) + seed in `conversation:new` |

Verify that session: server `tsc` 0 & `npm test` **192/192**; web `tsc -b` 0 &
`vitest` **286/286**; `cargo test` sidecar **6/6**; Chrome 149 probe to sidecar
(mismatch/expired → handshake failed, fresh certificate → `ready` successful).

**Real DB audit + dump (2026-10-09, advanced session).** Method: `psql` to
`nyx_app` (PostgreSQL 18.6) + `pg_dump` created by maintainer are restored to schema
scratch `dumpcheck` (then deleted) so it can be queried with full SQL.

- **Faithfulness dump:** row count of 18 identical DB↔dump tables, and md5 of content
  (`User`, `Message`, `Device`, `UserHiddenConversation`) same → valid dump analysis.
- **Drift schema:** `prisma migrate diff --exit-code` = 0 (identik `schema.prisma`).
- **Graph integrity:** 0 orphans in all 14 FKs; `seq` unique & ≤ counter per
  conversation (0 lines legacy `seq=0`); 100% `createdAt`/`lastMessageAt`/
  `updatedAt` sits at the 15 minute bucket limit (B3 proven in real data).
- **Sealed/tagged column:** 0 values ​​in the form of real UUID; `authSecret`/`deleteSecret`
  all 64-hex; membership (3 rows) is stored as routing identity
  sealed; `Message.senderId` NULL for 9 1:1 messages.
- **Guardrail bug (fixed this session):** `parseCopySections` uses `\n\\.`
  as terminator so for EMPTY tables (`FROM stdin;` → `\.` directly)
  its body swallows the next table block — that table is never audited. In dumps
  real effect: **the entire table `Message` (39 rows) passed the audit**, and
  `Message.repliedToId` was never encountered because the DB column name is
  `replied_to_id` (`@map`). Terminator is now anchored to the start of the line the target uses
  DB column name, plus anti-vacuum guard (`hasColumn` → column missing = FAILED, not
  green). Proof: with real secret, `privacy-dump-audit --dump --secrets`
  changed from **exit 0 false** to **exit 1** and pointed exactly
`Message.senderId: 6 identity LEAKS`; `Message.deleteSecret` is also audited
(0 → 18 values). Test: `tests/dumpAudit.test.ts` (9 → **12**, +3 regression).

**Two residual leaks found in real dump** (not yet repaired — need
maintainer's decision because it touches the pseudonym fallback path & metadata format):

1. `Message.senderId` = **original userId** on 6 of 30 group messages
   (`451b0e0a…`, 4 SYSTEM + 2 USERS). Cause: `realtimeHandlers.ts` saved
   `senderPseudonym ?? userId` (2 SYSTEM lines + 1 regular message line) and client
   doesn't always send `senderPseudonym` (`getMyPseudonym` isn't ready yet).
   This fallback was intentionally maintained for the v1 (26.2) group, but was dumped
   so you can map the sender. **Decided & executed 2026-10:** fallback
   userId removed (pseudonym required; otherwise userId is sealed server-side) —
   see §28.5 Tier 4.
2. `Conversation.encryptedMetadata` (the blob stored as is) contains the fields
   outer `senderId` = **group creator's original userId**. In dump: 1/1 existing metadata.
   Sumber: `web/src/utils/crypto.ts` (`senderPseudonym: … ?? myId`).

**Redisual Redis (outside the scope of 1.5):** of 89 keys, **18 contain the original userId** —
`sandbox:newchat:<userId>`, `rl:contact-bundle:<userId>`, `rl:story-view:<viewerId>:<authorId>`,
`rl:powverify:<userId>`, `otpkq:<requesterId>:<targetId>`. Existing family
helper-nya (`active_device`, `online_users`, `pow:user`, `cache:keys:*`) bersih.
All have TTL ≤24 hours, but Redis snapshots still leak who-viewed-who-story
& who-asks-prekey-who.

Verify this audit session: server `tsc --noEmit` 0, `npm test` **195/195**,
audit dump offline exit 1 (according to findings), schema scratch cleaned.


- Audit this: `docs/28-db-dump-threat-model.md`.
- Baseline before implementation: server 109/109, web 267/267, `tsc` web+server
  0 error, build web 0 (`main` @ `2464f23f`).
- After Tier 0–3 + residual: server **191/191**, web **282/282**, `tsc`
  web+server 0, build web 0. New tests: `schemaPrivacy` (7), `redisIdentity` (7),
  `presencePeers` (6, updated), `dumpAudit` (9), `vaultSeqPersistence` (4),
  `messageOrder` (6), `sentAtCapture` (5), `temporalBucket` (10),
  `messageSequence` (6), `tier2Residual` (5).
- **Verification that CANNOT be carried out in this session:** E2E Playwright (required
  Postgres+Redis ter-seed & `prisma db push`; at the maintainer's request the local DB was
not touched) and the live dump simulator path. E2E privacy claims are still necessary
  run in a real environment.

## 28.8 Progress Tier 0 (implementation)

Maintainer decision (2026-10-08): do full **Tier 0 + 1.1 & 1.2**, and
presence becomes **per-contact/subscription**.

**Already landed — "at-rest secret & identifier" (0.1, 0.3, 0.4, 0.5, 0.6):**

| # | Findings | Change |
|---|---|---|
| 0.1 (historical; credential deleted 2026-10-23) | D1 CRITICAL | `CredentialIssuerKey.privateKeyPkcs8` **removed from schema**; private key of env `GROUP_ISSUER_KEY_PKCS8` (dev: file `server/.nyx-issuer-key` 0600, auto-generated non-production, gitignored). Row DB is just `publicKeyJwk` + `keyVersion`; mismatch env↔DB = fail fast; production without env = fail-closed. Script `issuer-key:generate`/`issuer-key:export` has been removed along with the credential feature. |
| 0.3 | D5 | `RefreshToken.ipAddress` & `userAgent` **removed** from schema + all write paths (auth issueTokens, refresh, iframe engine). `GET /api/sessions` uses `Device.name` + `isCurrent`; Session UI also adjusted (dedupe per `deviceId`, not UA) |
| 0.4 | D7 | `Device.fingerprint` is stored indexed (`HMAC(pepper, fingerprint)`): auth register/login/recovery, `PUT /api/users/keys`, and check hardware-binding in `redisBridge` |
| 0.5 | D4 | `Tenant.apiKey` saved **sealed** (deterministic AEAD) → lookup still running; admin still sees original key (unsealed on admin-only endpoint, original key returned once on create) |
| 0.6 | D3 | `GroupState.authSecret` & `Message.deleteSecret` are now **SHA-256 hashes** (pattern `adminSecretHash`). `credentialTokenMatches` only accepts hashed stored values ​​— plaintext branch (legacy line) has been removed 2026-10 |

Helper tunggal: `server/src/utils/atRestSecrets.ts` (pepper, `pepperedIdentifier`,
`hashCredentialToken`, `credentialTokenMatches`, `sealAtRest`/`openAtRest`).
All pepper/keys come from env `NYX_AT_REST_PEPPER` (production: required).

**It used to be "not landed yet" — now it's ALL DONE (0.2, 0.7, 1.1, 1.2):**

| # | Items | Notes |
|---|---|---|
| 0.2 ✅ | Pepper blind index `usernameHash` | **Landing.** Register stores `HMAC(pepper, argonKlien)`; login/recovery-verify/register-check/user search uses candidate `[peppered, as-is]` (`findFirst` + `in`), so client & legacy lines are unchanged. Nonce recovery is keyed by a peppered identifier (Redis also does not load raw identifiers) with a candidate fallback. `isExactHash` accepts 43-char base64url (client Argon2id) **and** 64-hex (server echoed indexed value) so that the echoed invitation link can still be used to search for contacts. `engine.ts` (B2B user) also got peppered. Test: `tests/usernameBlindIndex.test.ts` (5 tests: privacy properties + wiring). |
| 0.7 ✅ | Presence per-contact | **Landing.** Snapshot `{type:'bulk'}` and broadcast `join`/`leave` now only contain **peers** (users who share the conversation), not the entire contents of `online_users`. Peer derived server from `UserHiddenConversation` (`utils/presencePeers.ts`), **not** client declaration — so no new leak exchange (have client send its contact list = new leak). Disconnect (`handleDisconnect`) uses the same path + `try/catch` so that DB failure does not thwart connection cleanup. Client: store conversation requests a refresh presence after creating a group so new member badges populate immediately; another path follows at the next presence refresh/connect (limitation aware). Tests: `tests/presencePeers.test.ts` (6 tests). |
| 1.1 ✅ | Blind receipts 1:1 | **Landed, then superseded by [docs/44 A].** The per-reader row (`MessageStatus.userId` = `conversationScopedTag`, server-derived, never a client value) is gone. A receipt is now one `ReceiptBatch` per acknowledgement keyed by the same peppered `readerTag` (idempotent proof only, unlinkable across conversations without the pepper), and the sealed payload names no reader at all (§44.13 item 3: aggregate tick, not a per-member list). Test: `server/tests/receiptBatches.test.ts`, `web/src/store/__tests__/messageReceiptAggregate.test.ts`. |
| 1.2 ✅ | `UserHiddenConversation.userId` | **Landing.** The column now contains the **sealed routing identity** (`sealAtRest` = deterministic AEAD, key from pepper), instead of the original userId. The server can still open it for routing (push/sweeper, broadcast profile, peer presence), but the DB dump alone no longer contains the membership list. Sealing is centered on `utils/routingIdentity.ts` (`routingIdentity`, `routingCandidates`, `resolveRoutingUser`, `upsertMembership`, `findMembership`, `deleteMembership`) — all writes pass through the helper (4 sites) and revocation uses `deleteMany` (unique deliveryToken). [2026-10 purge] `routingCandidates` returns **one** sealed value; plaintext & legacy reader candidates removed. Readers included in the adjustment: `messageSweeper`, broadcast profile `users.ts`, `presencePeers`, kick/leave `conversations.ts`. Test: `tests/routingIdentity.test.ts` + 2 old contracts updated |

**1.3/1.4 migration notes (final 2026-10):** after DB reset & no rows
long ago, `Story.authorTag` and `BlockedUser.blockerTag`/`blockedTag` were made
**NOT NULL** — no more NULL tag lines or plaintext read paths.

**Realized residuals (formerly, now CLOSED — Tier 1.5):** `Device.installationId`,
`Device.name`, `User.externalId` (B2B identity), and `MessageStatus.userId` for
1:1. The four are now sealed/tagged: `installationTag`, `nameSealed`,
`externalIdSealed`, and `conversationScopedTag` (1.1). See findings D4/D9/D10 and
§28.5 Tier 1.5.

Note 1.2: no more plaintext userId rows (DB reset 2026-09); lookup
uses a single sealed form. Residuals remaining after 1.2: graph
the conversation itself (`Conversation` + `Message.conversationId` + time) and
`Device.installationId` (see residual list above).

Note 0.2: The value `usernameHash` that the server sends to the client is now form
indexed — it joins the invitation link (`?u=`) and is echoed in flow recovery.
Privacy effect: links can no longer be reversed to the username without pepper (which is necessary
compared to before: Argon2id static salt = rainbow table global).
Remaining effect: the value remains a **stable identifier** between link recipients
(public pseudonym), the same as before — not a new decrease in privacy.

> **Historical:** operating procedure 0.1 above no longer applies. The credential
feature, the `GroupCredential`/`CredentialIssuerKey` models, and the
`GROUP_ISSUER_KEY_*` env vars were deleted on 2026-10-23; group auth is now
token-first.

## 28.9 Tier 2 decisions — temporal metadata (2026-10-08)

Maintainer decides: **Option B** for message (precision time move in
ciphertext + sequence via sequence per-conversation) and **bucket + tie-break
deterministic** for `Device.lastActiveAt`.

**Reasons why simple buckets were rejected (code audit findings):** `Message.createdAt`
not a cosmetic label but rather the backbone of the sequence — the pagination keyset cursor
(`routes/messages.ts:33-150`), client fetch-older (`store/message.ts:2041-2060`),
clock in bubble (`MessageBubble.tsx:239`), edit window 5 minutes
(`MessageItem.tsx:320`), and `docs/05`/`docs/08` ("ordering relies on createdAt").
Bucketing this column immediately breaks the order/scroll-history/clock.

**Phased plan (B1–B5 landed):**

| Phase | Coverage | Risk note |
|---|---|---|
| B1 ✅ | **Land.** `Conversation.messageSeq` (counter) + `Message.seq` + index `[conversationId, seq(sort: Desc)]`. Atomic increment via Prisma `increment` in transactions (util `utils/messageSequence.ts` → `reserveMessageSeq`), used in 4 create points (REST, WT `chat_message`, SYSTEM fulfilled_key & metadata_updated). Pagination cursor moves to `seq` (`parseMessageCursor` accepts seq **or** ISO date legacy); main sequence `seq`, `createdAt` becomes legacy line tie-break; mapper sends `seq` only >0. The client co-sorts with `seq` (fallback createdAt). Test: `tests/messageSequence.test.ts` (6) | **Backfill of old rows not yet executed** (no Postgres on dev machine) — pre-B1 rows remain seq=0 and sort via createdAt; backfill notes are below |
| B2 ✅ | **Landing.** The precision send time is sent in plaintext (`sentAt`), not the server field. Send: `store/message.ts` injects `sentAt: Date.now()` into an encrypted JSON object; decrypt: `captureSentAt()` in `messagePipeline.ts` (self-decrypt path + `stripProfileKey`) copies to `Message.sentAt` **then deletes fields** (required — collapse logic `Object.keys(parsed).length === 1`). View uses `sentAt` (bubble, edit window, ChatList, search) with fallback `createdAt`; `sentAt` persist local. Test: `web/src/lib/__tests__/sentAtCapture.test.ts` (5) | Frozen format (`ENCRYPT_DATA`/envelope/padding/opcode) is NOT touched. **Requires E2E verification** real decryption. **[2026-10-16]** `sentAt` local persistence is now **sealed `ENC1:`** (`docs/45` §45.7 WS-F): ms precision per message no longer plaintext in IndexedDB — ciphertext remains the only form `sentAt` leaving the device |
| B3 ✅ | **Landed.** `Message.createdAt` was cut by 15 minutes (`messageTimeBucket`) on all create paths (REST, WT chat_message, 2 SYSTEM) and `expiresAt` was **dropped from the same rough time** (otherwise `expiresAt − TTL` leaked createdAt). `Conversation.lastMessageAt` follows the same rough time. The local vault uses precision `sentAt` as the index when present. Test: `tests/temporalBucket.test.ts` | TTL sweeper tolerance ≤1 bucket (15 min). `ReceiptBatch.createdAt` is **also** coarsened the same way (explicit `messageTimeBucket()`, `expiresAt` derived from it) |
| B4 ✅ | **Landed.** `User.lastActiveAt` → `lastActiveDay` (bucket **day**, UTC) + index adjusted; written in `user.create` (auth & engine) and `issueTokens` (updateMany no-op if same day) — while also fixing a DMS bug that used to use stale values. `Device.lastActiveAt` is bucketed **15 minutes** (`deviceActivityBucket`) on all write paths, with deterministic tie-break `[{lastActiveAt desc},{createdAt desc}]` on all readers. Util: `utils/temporalBucket.ts`. Test: `tests/temporalBucket.test.ts` (10) | The "newest" device selection is now tied in 1 bucket → tie-break `createdAt`; DMS behavior changed (now actually follows activity) |
| B5 ✅ | **Landing.** `Message.id` → `@default(uuid())` (non-time-ordered); The old id `cuid()` remains valid (opaque to clients). Explicit id SYSTEM metadata `msg_sys_meta_<Date.now()>_…` replaced `sys_meta_<randomUUID>`. Guard at `tests/temporalBucket.test.ts`. **Completed for ALL default PK models**: User, Conversation, Device, Tenant, SessionKey, RefreshToken, PushSubscription, PreKeyPage, UserHiddenConversation, BlockedUser are all `@default(uuid())` — no `cuid()` left in the schema (D11). Validator `keys.ts` (formerly `.cuid()`) relaxed so that old (cuid) & new (uuid) users both pass | `Authenticator.id` is indeed an explicit PK (not a random id) |

**Migration note B1 (backfill `seq`):** row `Message` that existed before migration
has `seq = 0`. Order & pagination remains correct via tie-break `createdAt`,
but for full consistency the operator can run backfill after
`prisma db push`:

```sql
WITH ranked AS (
  SELECT id, ROW_NUMBER() OVER (PARTITION BY "conversationId" ORDER BY "createdAt" ASC) AS rn
  FROM "Message"
)
UPDATE "Message" m SET seq = r.rn FROM ranked r WHERE m.id = r.id;
UPDATE "Conversation" c
  SET "messageSeq" = COALESCE((SELECT MAX(seq) FROM "Message" m WHERE m."conversationId" = c.id), 0);
```

**Status B1–B5:** landed. Verification running **at that time**: server `tsc`
0 + `npm test` **173/173**; web `tsc -b` 0 + `vitest` **278/278** + `pnpm build` 0.
(Final total after Tier 2 residual + Tier 1.5/3 guard: server **191/191**, web
**282/282** — see §28.7.)
**E2E verified** required in real environment (Postgres+Redis+Playwright): B2/B3
touching decryption path & message display, and migration `seq`/bucket need
`prisma db push` + backfill `seq`.

**Overview of domino effects B1–B3 (continued).** Three derivative regressions were found when
reviewed changes before E2E and already closed:

1. **Pending messages without `seq` are sorted to the top of history.** Optimistic messages /
The offline queue doesn't have `seq` (the server hasn't ACKed it yet), so use a comparator
Pure `seq` has a value of 0 and every time it re-sorts (`processMessagesAndReactions`
called when a message comes in, sync, and load history) throws a "SENDING" bubble to the
longest position. New util `web/src/utils/messageOrder.ts` places messages
pending as **newest** (`MAX_SAFE_INTEGER`), legacy row remains at bottom;
used in 3 sort lines + test `web/src/utils/__tests__/messageOrder.test.ts`.

2. **The message time itself is rounded to 15 minutes.** Return ACK server does not load
`sentAt` (it lives in the ciphertext), so `updatedMsg` only has `createdAt`
rough → bubble & chat list displays bucket time. Bubble optimism now
saves `sentAt` (4 constructors: text, upload, file, voice), that value is used
when constructing the plaintext ciphertext, and is maintained on both ACK lines.

3. **Chat list order is client-side.** The server no longer stores an activity
clock (`lastMessageAt` removed, docs/44 J2), so it cannot return a sorted list.
The client orders by `sentAt` precision plus an id tie-break.

**Remainder that has not been closed (recorded):** `expiresAt`/sweeper shift ≤1 bucket
(15 minutes). `User.lastActiveDay` & `Device.lastActiveAt` change dead behavior
man's switch/"latest" device order (tie-break `createdAt`) — intentional
on B4. Backfill `seq` for old lines not yet executed (needs `db push`).

**CLOSED (residual local `seq`):** `seq` is now persisted to ShadowVault
(`DecryptedMessageRecord.seq` in `web/src/lib/shadowVaultDb.ts`, write in
`upsertMessages`, read at `parseRecordsToMessages`). Previously, after reloading the pagination cursor
lost `seq` and fell into the ISO-dated legacy path which could redo some of it
page; now `oldestMessage.seq` remains available. Guards:
`web/src/lib/__tests__/vaultSeqPersistence.test.ts` (4 test).

**Tier 2 complete.** Residual 2.2 (sealed `repliedToId`), 2.3 (`Authenticator.counter`
conscious decision: retained), and 2.4 (OTPK cycle) has landed — check it out §28.5
*Tier 2*.

## 28.10 Design references (Signals) — what is captured & what is not

The above decisions were not improvised; some are taken consciously from
audit source Signal (the Signal sources) as a benchmark of "what real ZK looks like":

- **Presence (D14/1.5).** Signal **does not provide** presence "online"/"last
seen" as a product feature at all; existing social signals (typing indicators, read receipt) is limited
per-conversation. NYX previously broadcast instead global online roster — that's what we removed, then replaced
with a subscription per-contact to be requested. References:
`Signal-Server/service/src/main/java/org/whispersystems/textsecuregcm/push/MessageAvailabilityListener.java`,
and the absence of a global presence model in `Signal-Desktop/ts`.
- **Contact discovery (D2/D14 analogue).** Contact Discovery Service (`Icelake`, PSI)
use *private set intersection* so that the server does NOT learn the address book
  client. The same principle is used in NYX: the server derives a list of peers from
  `UserHiddenConversation` itself, instead of receiving contact declarations from clients
  (`collectPresencePeers`) — if the client can send their contact list, we
  just created a new leak.
- **Unidentified membership (D2/D8/D9).** Same issue as *key
  transparency* Signal (`key-transparency-server`): server stores evidence
  membership that can be verified without storing identity in any form
  open. NYX uses `conversationScopedTag`/`sealAtRest`; `key-transparency-server`
  using append-only + commitment logs. The transparency log has not yet been adopted (roadmap).
- **At-rest secrets (Tier 0).** Signal Pattern stores secrets *on the client* and
  letting the server only see the hash/commitment: `registration-service`
  (registration without exposing identity), `node-sqlcipher` +
  `Signal-Sqlcipher-Extension` (encrypted local DB), `Signal-FTS5-Extension`
(local search without plaintext to the server). This is the reason
  `hashCredentialToken` / `sealAtRest` / ShadowVault are treated as formats
  beku.
- **Post-quantum ratchet (Tier 2).** `libsignal` +
`SparsePostQuantumRatchet` (SDH-based, sparse) is the direction that NYX follows with
  PQ-DR 1:1 + sender-key fan-out group; no precision timestamp necessary
  out to the server, so that `createdAt` can be brute-forced without breaking the protocol.
  Rujukan: `libsignal/rust/protocol/src/ratchet`, `SparsePostQuantumRatchet/`.

**What NOT to take:** Signal has a formal release & audit schedule; NYX yet.
The table in this document replaces it as a local guardrail — not a replacement
third party audits.

---

## 28.11 External review 2026-10-15 — two findings that have NOT been fully closed

Two findings from the comprehensive review (R4/R5 in `reviewer.md`) were deliberately **not**
solved by changing the format, and note it here so it doesn't get lost:
both are design limits that operators must understand, not bugs that can
patched without consequence.

### R4 — one pepper, envelope without version

`NYX_AT_REST_PEPPER` lowers **all** at-rest keys. Which is correct (don't
tampered): each destination has been separated via an HMAC label —

| Goals | Derivation | Notes |
|---|---|---|
| Blind index | `HMAC(pepper, value)` | low-entropy input → required keyed |
| Seal lock | `HMAC(materi, "NYX_AT_REST_SEAL_V2")` | domain-separated; `p1` uses pepper as the material |
| Nonce deterministik | `HMAC(materi, "NYX_AT_REST_SEAL_V2:nonce:<keyId>:" ‖ plaintext)` | bound to the key id |
| AAD envelope | `NYX_AT_REST_ENV_V2:<keyId>` | Ciphertext cannot be transferred between key ID |
| Receipt/installation tag | `HMAC(pepper, "receipt:…" / "install:…")` | domain-separated, cannot be correlated across conversations |

**Status 2026-10-25 — (a) and (b) for seal column has been closed, (c) and rotation
blind index remains open:**

- (a) ✅ Single format `ENC2:<keyId>:<base64url(nonce‖ct)>` with AAD
  `NYX_AT_REST_ENV_V2:<keyId>`. No more bare base64url/key read paths
  id `0`; corrupted value or unknown key id → `openAtRest` null. Look
  `server/src/utils/atRestSecrets.ts`.
- (b) ✅ Key ring seal: `NYX_AT_REST_KEYRING` (JSON `{active, keys}`) or file
  custody (`NYX_AT_REST_KEYRING_FILE`), with pepper derivative `p1` always
  loaded. No re-seal job: lookup uses active key, so ring rotation
  only safe before there is a sealed line (`docs/10` §10.17).
- (c) ❌ Blind index (`HMAC(pepper, value)`) **cannot be rotated from server**:
  HMAC is one way and plaintext is not saved. Column rotation is only possible
  from the client (or account reset), so do not schedule pepper rotation with
  I hope all the columns will change too.

**Current procedure:** keep the pepper **and** key ring in the correct place
also backed up **separately from the DB backup** (if it's lost along with the DB, it's not there
that can be recovered; if it leaks, the dump becomes the plaintext equivalent). Key rotation
seal = add new slot in key ring → deploy → re-seal (`--apply`) → verify
dry-run 0 legacy/0 unreadable → just delete the old slot. Do not start rotation
without DB backup + old key ring.

### R5 — "value as is" lookup candidates in the life path

`identifierLookupCandidates(v)` = `[HMAC(pepper, v), v]`. Second candidate **not**
legacy row tolerance; it is used for the ter-pepper value that the client echoes:

- profile-sharing link (`/u/<hashId>`, `/connect?u=…`) → `/api/users/search`;
- account recovery & identity verification (`/restore` sends ID hash as is);
- login sent from stored value (`restoreNotSynced`).

Consequences to understand: whoever holds the **dump** already knows
the entire value of the pepper, and can send it back to live service for
find accounts (login still requires a password; pepper still protects mapping
*username → account*). What should not be concluded: pepper alone is enough for
making the lookup useless for the dump holder.

Current mitigation: rate limit per IP on all paths, and
public searches are restricted (sandboxes can only allow exact lookups,
`users.ts` `isExactHash`). Full fix = **separating "ID to share"
from the blind index** column (separate `shareId` column + second candidate restricted to
search endpoint).

Full repair status (2026-10-21): **landed.** `User.shareId` (`s1_` +
32 random bytes base64url, `@unique`, nullable) filled in at register and lazily
at login / `GET /me` (`utils/userShareId.ts`). `/api/users/search` accepts
`shareId` and looksup column `shareId` itself — not a blind index. Client
(`ShareProfileModal`, `usernameLink`) writes new link `/u/<shareId>`.
The old 43-char/64-hex link is still read so that the QR that is already circulating is not
dead, so the second candidate removal step from the auth path (login/restore)
still **not yet** — need to deprecate old links first.

## 28.12 Phase 8 unlinkable mailbox (implemented 8A–8G, 8I; 8H decision gate open)

The contract is frozen in `docs/45` Phase 8 (8A) and implemented in 8B–8G plus
8I. `GroupMailboxItem` and `Message` are removed; sealed traffic uses
`MailboxItem` rows with no sender/recipient account or conversation column.
Membership rows (`UserHiddenConversation`) still keep `conversationId`,
`tokenHash`, `tokenEpoch`, `readerTag` and sealed `userId` (`ENC2`) for group
membership auth, and the running service holds the at-rest key to open
`userId`; sealed mailbox paths use `MailboxCredential` and `MailboxGrant` with
no `userId`/FK. A presented membership token can still be tied to an account
and conversation, even though message content stays E2EE.

The OHTTP split protects less than it looks: the relay sees client IP and the
encrypted OHTTP blob, and the gateway decapsulates the inner request. Sealed
mailbox routes strip the stable HMAC(IP) `x-nyx-ohttp-client-tag` at the
gateway, but non-sealed OHTTP routes still forward it for rate limiting. Raw IP
is hidden from the API, while requests to those non-sealed routes from one IP
can still be linked. Relay/gateway separation holds only under non-collusion
(RFC 9458).

| Actor in Phase 8 | Sees | Does not see / boundary |
|---|---|---|
| OHTTP relay | IP, timing, encrypted OHTTP blob/size | Inner path/body, handle, sender/content; rate-limits by IP and strips the stable tag before API. |
| OHTTP gateway | Decrypted mailbox path/headers/body (`recipientTag`, `NYX-SS1`) | Plaintext, sender, conversation or account credential; content-free logs. |
| API | `MailboxItem` rows and presented pull tags | Sender/recipient account or conversation id; no account lookup, account push or `sendJsonToUser` on the sealed path. |
| Redis | Mailbox rate-limit keys; conversation-token presence leases; account-bound call routing | Sealed payload or mailbox account link; calls stay account-bound, presence/typing stay token-scoped. |
| Postgres | `MailboxItem`, `MailboxCredential`, `MailboxGrant` (no account/conversation columns) | Join from mailbox row to `User`; legacy `Message`/`GroupMailboxItem` are removed at cutover. |
| Push service | Push endpoint and wake-up timing | Content, sender or conversation id; wake-up only. |
| Sidecar | IP and account JWT/ticket for calls and key sync | Mailbox wake was removed; calls/key sync stay account-bound, separate proxy domain is not no-trace. |

Implemented: `GroupMailboxItem` is replaced by `MailboxItem` (recipientTag,
kind, payload, createdAtBucket, expiresAt, seq; no sender/user/conversation),
`UserHiddenConversation.userId` leaves the sealed mailbox path in favour of
`MailboxCredential` (tokenHash, epoch, expiresAt, tag; no userId/FK) and
`MailboxGrant` (derived grant tokenHash, expiresAt; no tag/epoch/account or
conversation), sealed send stops writing `Message` rows, and sealed OHTTP
post/pull strips the stable relay IP tag at the gateway. Credential
issuance/renewal uses only the opaque grant token and
`UserHiddenConversation.mailboxGrantHash`; direct 1:1 handles derive from the
shared session seed and rotate daily, and deleting the membership's grant on
ban/logout-all/kick/leave rejects pulls immediately. **Exact residual: full
no-graph/no-trace is not yet achieved.** The dump still has sealed
`userId`/`conversationId` plus opaque `mailboxGrantHash`; recipient handle
during pulls, relay IP, coarse timing, push wake-up timing and account-bound calls/key sync remain
visible; presence/typing are token-scoped; see 8H for the decision gate. Contract
and limits: `docs/45` Phase 8 (8A), `docs/03` §3.7.1 D4, `docs/37` §37.3.2.
