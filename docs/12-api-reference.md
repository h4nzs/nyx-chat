# 12 — API Reference (complete catalog)

Base URL: `https://api.nyx.example/api`. JSON request bodies are limited to **1 MB** (raw
binary endpoints have their own limits). Session cookies: `at` (access, 15 m) and `rt`
(refresh, 30 d), HttpOnly. CSRF: for cookie-authenticated non-GET requests send the
`CSRF-Token` header (or `x-csrf-token`) with the token from `GET /api/csrf-token`; the
CSRF cookie is `x-csrf-token`, and per-client state is keyed by the
`x-nyx-installation-id` header (fallback: `CF-Connecting-IP`). Requests with
`Authorization: Bearer` carry no cookie, so CSRF does not apply.

Most routes call `requireAuth`: cookie `at` or `Authorization: Bearer <token>`. Some
routes use the **conversation token** instead — headers `X-Nyx-Conversation-Token`,
`X-Nyx-Token-Epoch`, `X-Nyx-Token-Time`, `X-Nyx-Token-Proof`. The OHTTP-scoped token
(`typ: ohttp`, 120 s) is accepted by `requireAuth` only on the OHTTP allowlist
(`403 OHTTP_SCOPE_DENIED` elsewhere). The OHTTP router and the token-first
`/api/groups` router mount **before** CSRF; `/api/pir/:server/(manifest|query)` and
`/api/keys/kt/search` skip CSRF only when the request has **no** session cookie.

Conventions: `:id` = CUID, keys are base64url, ciphertexts are opaque strings. Responses
are JSON; errors use `{ "error": "..." }`.

**Client version header (R2, 2026-10-15).** Every REST call from the web app sends
`x-nyx-client-version: <build version>`. When the operator sets `MIN_CLIENT_VERSION`, a
request from an older client is rejected **before CSRF and before any route** with:

```http
426 Upgrade Required
{ "error": "CLIENT_TOO_OLD", "message": "...", "clientVersion": "3.0.0", "minimumVersion": "3.1.0" }
```

The gate is **off when `MIN_CLIENT_VERSION` is unset**, and a request **without** the
header passes (clients shipped before 3.0.0 do not send it) — see `docs/10` §10.14. With
`CLIENT_VERSION_REQUIRE_MUTATIONS=1` that leniency applies to reads only: a **mutation**
(`POST`/`PUT`/`PATCH`/`DELETE`) with no readable version header is rejected as well:

```http
426 Upgrade Required
{ "error": "CLIENT_VERSION_REQUIRED", "message": "...", "minimumVersion": "3.1.0" }
```

`/health*` is never gated.

---

## auth — `/api/auth`

| Method | Path | Auth | Body / Notes |
|---|---|---|---|
| POST | `/register/attestation-options` | public (`authLimiter`) | WebAuthn registration options for device attestation (`attestationType: direct`, platform, UV required); the challenge is stored in Redis |
| POST | `/register` | public (`authLimiter` + Turnstile) | `{usernameHash, password, encryptedProfile?, pqPublicKey, signingKeyV2, encryptedPrivateKeys?, deviceName?, turnstileToken?, attestation?: {challenge, response}, attestationUnavailable?}` + headers `X-Nyx-Fingerprint`, `X-Nyx-Installation-Id` → `{user, accessToken, deviceId}`. `pqPublicKey` = X-Wing 1.216 B, `signingKeyV2` = ML-DSA-65 1.952 B |
| POST | `/login` | public (`authLimiter`) | `{usernameHash, password, pqPublicKey?, signingKeyV2?, encryptedPrivateKey?, deviceName?, deviceId?}` + fingerprint/installation headers → `{user, accessToken, deviceId, encryptedPrivateKey?}` |
| POST | `/refresh` | cookie `rt` | Rotates tokens → `{accessToken}`. Replay is classified (dead family → 401 without alarm; direct successor retry in `REFRESH_REPLAY_GRACE_MS` → resume; original replay → family revived + `force_logout` scoped `deviceId`) |
| POST | `/logout` | cookie | Body `{endpoint?}` (also deletes the push subscription for that endpoint); revokes the refresh family, clears cookies |
| POST | `/logout-all` | `requireAuth` | Revokes all sessions of the user + Redis `active_device` |
| GET | `/recover/challenge?identifier=` | public (`authLimiter`) | `{nonce}` — 300 s recovery challenge for an identifier hash |
| POST | `/recover` | public (`authLimiter`) | `{identifier, newPassword, newEncryptedKeys, pqPublicKey, signingKeyV2, signature?, signatureV2?, timestamp, nonce}` → `{message, accessToken}` (timestamp ±5 min) |
| GET | `/webauthn/register/options` / POST `/webauthn/register/verify` | `requireAuth` | Passkey registration |
| GET | `/webauthn/credentials` | `requireAuth` | List own passkey credentials |
| GET | `/webauthn/login/options` / POST `/webauthn/login/verify` | public | Passkey login (challenge cookie `webauthn_challenge`, 60 s; returns `encryptedPrivateKey` when the device is recognized) |
| POST | `/link/claim` | public (`authLimiter`) | New device scans QR: `{token, pqPublicKey, signingKeyV2, encryptedPrivateKey, deviceName?, linkTag}` (all required, `linkTag` = 43-char base64url; `pqPublicKey` 1.216 B, `signingKeyV2` 1.952 B) + `X-Nyx-Installation-Id` new device → `{pendingId}`. One-time use token; old device gets `auth:linking_request` over realtime |
| GET | `/link/status/:pendingId` | public (`authLimiter`) | `{state: 'pending'\|'approved'\|'expired', history: 'none'\|'preparing'\|'ready'}` — new device polls; `history` only meaningful when approved |
| POST | `/link/approve` | `requireAuth` | `{pendingId, expectHistory?}` → `{ok, deviceId}`. Creates the Device row for keys registered during claim + KT log entry. Only the owner's account is pending. `expectHistory: true` marks the new device for the **history archive** (`docs/40`) |
| POST | `/link/deny` | `requireAuth` | `{pendingId}` → `{ok}`; state deleted |
| POST | `/link/complete` | public (`authLimiter`) | `{pendingId, password}` → `{deviceId, usernameHash}` (409 if not approved/expired, 401 bad password). Password is verified **before** the state is burned. **No** token is issued here: the client continues with `POST /login` so there is only one session path |
| GET | `/pow/challenge` | `requireAuth` | `{salt, difficulty}` — difficulty = `min(4 + count, 8)` per 24 h identity budget (300 s challenge TTL) |
| POST | `/pow/verify` | `requireAuth` | `{nonce}` → verified tier; max 30 attempts/hour per user |
| GET | `/transport-ticket` | `requireAuth` | Short-lived ticket for WebTransport connect |
| POST | `/burner` | public (`burnerLimiter`, 30/h) | Create a burner guest session (GUEST role, random guest/device ids) |
| POST | `/ohttp-token` | `authLimiter` + `requireAuth` | `{token, expiresInSeconds: 120}` — OHTTP-scoped bearer token, valid only for allowlist targets; `404` if `OHTTP_ENABLED` is empty |

### link history — `/api/auth/link/history` (mounted only when `LINK_HISTORY_ENABLED` is not off)

| Method | Path | Auth | Body / Notes |
|---|---|---|---|
| GET | `/limits` | `requireAuth` (`generalLimiter`) | `{maxBytes, verified}` — same effective quota as presign enforcement |
| POST | `/presign` | `requireAuth` (`uploadLimiter`) | `{deviceId, size, urlTtl?}` → `{uploadUrl, size, urlTtl}`. The target device must belong to the account and be created ≤30 min ago (`409 DEVICE_LINK_WINDOW_CLOSED`); unverified accounts are limited to 25 MB; `503 LINK_HISTORY_UNAVAILABLE` without R2 |
| POST | `/ready` | `requireAuth` (`generalLimiter`) | `{deviceId, size, digest, sealedKey, records, signature, signingKeyV2}` → `{ok, size}`. `size` must match the R2 object; `signature` = 4.412-char base64url ML-DSA-65, `signingKeyV2` = 2.603-char and must equal the uploading device's key |
| POST | `/abort` | `requireAuth` (`generalLimiter`) | `{deviceId}` → `{ok}`; clears intent/presign/state + R2 object |
| GET | `/` | `requireAuth` (`generalLimiter`) | New device: `{state:'none'}` or `{state:'ready', size, digest}` |
| POST | `/download` | `requireAuth` (`generalLimiter`) | New device: `{downloadUrl, sealedKey, size, digest, urlTtl}`; does not burn state (import can be retried) |
| POST | `/consume` | `requireAuth` (`generalLimiter`) | `{digest}` → `{deleted, existed}`; deletes R2 + state object (one time use, idempotent) |

## users — `/api/users`

Router-level `requireAuth` for all routes.

| Method | Path | Notes |
|---|---|---|
| GET | `/me` | Own profile (opaque encryptedProfile) |
| PUT | `/me` | Update `{encryptedProfile?, autoDestructDays?}` (0–365) → returns updated user + emits `user:updated` |
| POST | `/me/complete-onboarding` | Set `hasCompletedOnboarding` → `{success: true}` |
| POST | `/me/logout` | Revoke own refresh family + blacklist the access-token JTI (Redis `revoked_jti:`), clear cookies |
| DELETE | `/me` | Body `{password}`; 204. Marks `deletionStartedAt` (kept on failure so a retry resumes; presign rejects it in the meantime), purges R2 objects via ledger `UploadedObject` + cloud backup, purges sealed owned rows, writes a tombstone (`503 ACCOUNT_DELETE_STORAGE_UNAVAILABLE` if R2 purge fails), clears cookies and KICKs the account |
| GET | `/me/devices` | List own devices |
| DELETE | `/me/devices/:deviceId` | Remove a device |
| GET | `/me/blocked` | List blocked users |
| GET | `/me/contact-bundle?version=` | `{encryptedBundle, version}` or `{encryptedBundle: null}`; `unchanged: true` when `version` matches |
| PUT | `/me/contact-bundle` | `{encryptedBundle (≤512 KiB chars), version}` → `{success: true}`; max 30 writes/hour (`429 CONTACT_BUNDLE_RATE_LIMIT`) |
| DELETE | `/me/contact-bundle` | Clear the stored contact bundle |
| GET | `/search?q=<hash>` | Search by identifier hash (`43` base64url chars, `64` hex) or share id. Raw value rejected `400 INVALID_IDENTIFIER_HASH`; returns up to 20 users |
| POST | `/search/oprf` | `{blinded}` (32 bytes, 43 base64url chars) → `{suite, evaluated}`. Public + CSRF; `503 PIR_OPRF_DISABLED` if `PIR_OPRF_ENABLED` is empty |
| GET | `/:id` | Public profile + latest device public keys (for safety numbers) |
| POST | `/:id/block` / DELETE `/:id/block` | Block / unblock |

## conversations — `/api/conversations`

`GET /:id/metadata` authenticates with the **conversation token**; all other routes use
`requireAuth` (router-level after the metadata route).

| Method | Path | Notes |
|---|---|---|
| GET | `/:id/metadata` | Conversation metadata for a token holder (raw body kept for token proof) |
| POST | `/` | Create (1:1 or group). Group create **must** carry `adminSecretHash` (SHA-256 hex of the admin capability token) — missing → 400. Sandbox: 3/day for unverified → `SANDBOX_LIMIT` |
| GET | `/:id/membership-token` | Own token epoch status (creates nothing) |
| POST | `/:id/membership-token` | Body `{token, mailboxGrantToken?}` → `{tokenEpoch}`; enrolls/refreshes the caller's conversation token and stores its `mailboxGrantHash`. Direct 1:1 passes the grant token; groups accept `mailboxGrantToken` only together with the matching creator-issued `token`, so self-rotation moves the mailbox handle without replacing membership. `409 GROUP_TOKEN_MANAGED_BY_METADATA` when a group token does not match |
| POST | `/:id/message-request/accept` / `/:id/message-request/decline` | Accept/decline a message request → `{status: 'ACCEPTED'\|'DECLINED'}`; `404 MESSAGE_REQUEST_NOT_FOUND` |
| PUT | `/:id/details` | Update `{encryptedMetadata}` — requires a valid group member token (`X-Group-Token`). Group permissions are inside the encrypted metadata, so receivers validate admin-only transitions. Optionally fans out `targetRecipients` metadata update |
| POST | `/:id/participants` | Add participants `{userIds, deliveryTokens}` (authorization via group admin/member gate) |
| DELETE | `/:id/participants/:userId` | **Admin-only** (`X-Admin-Token`): removes the member and atomically rotates the group auth secret; returns `{ authSecret }` for encrypted metadata redistribution |
| DELETE | `/:id/leave` | Leave group (member token gate) |
| POST | `/:id/key-rotation` | Request sender-key rotation — requires `X-Admin-Token` (fail-closed when `adminSecretHash` is NULL) |
| DELETE | `/:id/group` | **Admin-only purge** (`X-Admin-Token`): deletes the conversation + messages + delivery tokens, emits `conversation:deleted`; `409 MEMBERS_REMAIN` while non-owner delivery tokens still exist |
| DELETE | `/:id` | Delete/hide conversation for the caller |

## groups — `/api/groups` (token-first, no cookies/JWT)

The router mounts **before** the CSRF layer (`app.ts`): endpoints are authenticated by a
possession token in the body, or by admin capability (`X-Admin-Token`) in the header. No
handler reads `userId` (`docs/37` §37.3). Per-token Redis buckets: sync 120/min, refresh
10/min.

| Method | Path | Notes |
|---|---|---|
| POST | `/sync` | Anonymous discovery: `{tokens[] (≤200), ids? (≤200), proofs? (≤20)}` → `{conversations, memberships, unknown, truncated}`. `proofs` = Privacy Pass token (one token = one sync, bound to `conversationId`). `PP_SYNC_REQUIRED=1` → 403 `PP_PROOF_REQUIRED` without valid proof. OHTTP allowlist body limit 64 KB |
| POST | `/invites/claim` | Anonymous offline invite bootstrap over OHTTP: `{claimTag, signingKeyV2, signature}` where `claimTag = base64url(SHA-256("NYX-GROUP-INVITE-CLAIM-TAG-V1" || signingKeyV2))` and `signature` is ML-DSA-65 over `NYX-GROUP-INVITE-CLAIM-V1:<claimTag>`. No cookies, JWT or account lookup; 403 `INVITE_CLAIM_REJECTED` on bad proof. Returns `{invites:[{conversation, deliveryToken}]}`. OHTTP body limit 16 KB and relay client tag dropped |
| POST | `/token/refresh` | `{token}` (member token) → `{expiresAt, epoch}`; 410 `TOKEN_STALE` when the era is over, 404 `TOKEN_UNKNOWN` |
| POST | `/pp/issue` | `{groupToken?, memberToken, commitments[] (1–10), scope?}` → `{accepted, suite}`; `scope: 'send'` issues send-quota proofs for the current epoch (1:1 conversations need no `groupToken`); 403 `GROUP_AUTH_REQUIRED`, 409 `PP_ISSUE_REJECTED`; limit 30/hour |
| POST | `/pp/redeem` | `{conversationId, tokens[] (1–20)}` → `{accepted, spent, invalid}`; 403 `PP_TOKEN_REJECTED` if none accepted |
| GET | `/:id/epoch` | Admin capability → `{epoch, rotatedAt, createdAt, messageSeq}` — basis for PCS rotation decisions at clients (`docs/37` §37.3.6) |
| POST | `/:id/epoch` | Admin capability → `{token, epoch, expiresAt}` — rotates the group token/era. Raw tokens are only returned to capability holders |
| DELETE | `/:id/membership` | Revoke by token holder: deletes own `UserHiddenConversation` row (epoch **not** bumped) → 204; 404 `TOKEN_UNKNOWN`, 410 `TOKEN_STALE` |

## mailbox — `/api/mailbox` (docs/45 Phase 8)

The old `/api/messages` history/ack/receipts/view-once routes are removed;
local encrypted SQLite is the sole source of older history. Sealed sender
delivery uses opaque mailbox items and per-tag delivery capabilities.

| Method | Path | Notes |
|---|---|---|
| POST | `/post` | `{items:[{recipientTag, kind, payload}], ppProof, ppTag?, ppEpoch?, idempotencyKey?}` — opaque sealed item; `ppProof` is always required and scoped to a rotated handle + daily epoch (`403 PP_PROOF_REQUIRED/SPENT/REJECTED`); per-handle 30/min + 300/day quota and relay-side per-IP limit; wakes credentials by tag with a content-free push (unless `MAILBOX_PUSH_WAKEUP=off` or `PRIVACY_STRICT_MODE=1`) |
| POST | `/grant` | `{grantToken}` — renews the opaque 24 h grant over OHTTP; looks up only `UserHiddenConversation.mailboxGrantHash` (no account/member token/tag) and upserts `MailboxGrant` by hash. 404 `TOKEN_UNKNOWN` means the membership row/grant was revoked or expired (client falls back to authenticated enrollment) |
| POST | `/credential` | `{grantToken, tag, pushSubscription?}` — issues/rotates one capability per daily handle epoch (TTL capped at grant expiry, previous token revoked) over OHTTP. `tag = HMAC-SHA256(grantToken, "nyx-mailbox-v2:<epoch>")` for current or 2 retained epochs. 403 `MAILBOX_TAG_MISMATCH`, 404 `TOKEN_UNKNOWN` (client calls `/grant` and retries). Server stores only credential hash/tag/epoch/expiry + sealed push subscription; grants store hash/expiry only |
| POST | `/pull` | `{tags[], cursor?, limit?, credentials:[{tag, credential, grantToken}]}` — validates each credential and checks the live `MailboxGrant` row, so deleting a grant (ban/logout-all/kick) rejects pulls immediately; tags across handles are batched up to 32 |
| POST | `/push` | `{tag, credential, subscription\|null}` — bind/clear content-free push subscription for a valid capability |

OHTTP-wrapped sealed mailbox routes are listed below; direct calls only when OHTTP is disabled.

## keys — `/api/keys`

| Method | Path | Notes |
|---|---|---|
| POST | `/prekey-bundle` | Upload own v2 bundle: `{pqIdentityKey, signedPreKey:{pqKey}, signingKeyV2, signatureV2, encryptedPrivateKeys?, usernameHash?}` — `pqIdentityKey`/`pqKey` = X-Wing 1.216 B, `signingKeyV2` = ML-DSA-65 1.952 B, `signatureV2` = ML-DSA-65 over the bundle transcript (validated); also keeps the server's device copy in sync and, with `usernameHash?`, writes a key rotation to the KT log (`docs/32` WS-A) |
| GET | `/prekey-bundle/:userId` | Fetch a user's bundle (Redis-cached 1 h, first/active device). Default consumes one OTPK atomically; `?otpk=read` returns identity + signed pre-key only (PIR/preview) |
| POST | `/prekey-bundles` | Batch fetch (≤50 userIds); consumes one OTPK per device |
| POST | `/public-keys` | Batch public keys (≤50 userIds) → `{pqPublicKey, signingKeyV2}` per device |
| POST | `/upload-otpk` | Refill one-time prekeys: `{keys:[{keyId, pqPublicKey}]}` (1–100, stored as one page per request; `pqPublicKey` base64url X-Wing). Overlapping page → 200 `Pre-key page already stored.`; new page → 201 |
| GET | `/count-otpk` | Remaining OTPK count → `{count}` |
| DELETE | `/otpk` | Reset OTPKs (204) |
| GET | `/initial-session/:conversationId/:sessionId` | Initial session key for a conversation → `{encryptedKey, initiatorCiphertextsStr, initiatorSigningKeyV2}` |
| GET | `/turn` | WebRTC ICE servers: operator coturn primary (`TURN_URLS` / `TURN_STATIC_AUTH_SECRET`, credential username uses `identityTag`, TTL `TURN_TTL`) plus `ICE_STUN_URLS`; if coturn is not configured, Cloudflare TURN backup (`CF_*`); with neither, STUN-only if `ICE_STUN_URLS` is set, else `503 TURN_NOT_CONFIGURED` |

### keys/kt — `/api/keys/kt` (Key Transparency reads; mounted before `/api/keys`)

| Method | Path | Notes |
|---|---|---|
| POST | `/search` | `ktProofLimiter`, no `requireAuth` (OHTTP allowlist target; CSRF skipped only without session cookie); body = KT search input → encoded proof. OHTTP body limit 4 KB |
| GET | `/search` | `generalLimiter` + `requireAuth`; same proof, query params |
| GET | `/distinguished` | `generalLimiter` + `requireAuth`; `{last?}` → distinguished proof |
| POST | `/monitor` | `generalLimiter` + `requireAuth`; `{monitorRequest}` (base64url ≤128) → monitor proof |
| GET | `/config` | `generalLimiter` + `requireAuth`; public KT config (ABI 2); `503 KT_QUERY_DISABLED` when `KT_QUERY_URL` is unset |
| GET | `/head` | `generalLimiter` + `requireAuth`; current tree head (`GET /api/keys/kt/head`) |

## call-tokens — `/api/call-tokens`

| Method | Path | Notes |
|---|---|---|
| POST | `/` | `requireAuth`; `{userIds?[] (≤32)}` → `{self, peers}` — per-user opaque relay tokens for the caller and known peers (peers limited to known user ids) |
| POST | `/resolve` | `requireAuth`; `{tokens[] (≤64)}` → `{users: {token: userId \| null}}` |

## sessionKeys — `/api/session-keys`

Router-level `requireAuth`.

| Method | Path | Notes |
|---|---|---|
| GET | `/:conversationId/devices/:deviceId` | Fetch relayed session keys |
| POST | `/:conversationId/ratchet` | `{sessionId, keys}` — distribute ratchet key material (blind) |

## presence — `/api/presence`

Conversation-token authenticated; `presenceLimiter` applies to the router and each scope
allows 30 requests/60 s per token/epoch.

| Method | Path | Notes |
|---|---|---|
| GET | `/:conversationId` | `{participants, online, rev}` — local tag → userId map + online state (`Cache-Control: no-store`) |
| POST | `/:conversationId/poll` | `{since?}` — wait for a presence event (server holds the poll briefly) |
| POST | `/:conversationId/typing` | `{isTyping}` |
| POST | `/:conversationId/away` | Mark the caller away |

## sessions — `/api/sessions`

| Method | Path | Notes |
|---|---|---|
| GET | `/` | List active sessions (UA-parsed, marks the current one) |
| DELETE | `/:jti` | Revoke a session — revokes the whole token family + Redis blacklist |

## stories — `/api/stories`

| Method | Path | Notes |
|---|---|---|
| POST | `/` | Create story. Body `{encryptedPayload (≤256 KB), mediaObjectKey?}`; `mediaObjectKey` must be owned by the user (ledger R2, 403 otherwise) and not used by another active story (`409 STORY_MEDIA_IN_USE`); quota 20 stories/24 h (`429 STORY_RATE_LIMIT`) |
| GET | `/user/:userId` | List a user's active stories |
| GET | `/:id` | Fetch story |
| DELETE | `/:id` | Delete story + R2 media object |

## uploads — `/api/uploads`

| Method | Path | Notes |
|---|---|---|
| POST | `/presigned` | `requireAuth`, `uploadLimiter`; `503 STORAGE_NOT_CONFIGURED` without R2. Body `{fileType, folder, fileSize, urlTtl?, fileRetention?}` — `fileType` **must** be `application/octet-stream`; `folder` ∈ `avatars`\|`groups`\|`attachments`\|`misc`; `fileSize` **required** and pinned as co-signed `ContentLength`; limits 5 MB avatars/groups, 500 MB attachments (plus padding + secretstream framing). Verified accounts only (`403 SANDBOX_UPLOAD_RESTRICTION`); `409 ACCOUNT_DELETION_IN_PROGRESS`; per-account hourly byte quota `429 UPLOAD_BYTE_QUOTA_EXCEEDED` (`UPLOAD_BYTE_QUOTA_BYTES`, default 5 GiB). Unconfirmed rows expire after 7 days. Returns `{uploadUrl, key, keyToken, publicUrl, mode, pendingExpiresAt}`. `urlTtl` max 15 min; `fileRetention` max 30 days |
| POST | `/confirm` | `requireAuth`, `generalLimiter`; body `{key, keyToken, checksum (SHA-256 hex), fileRetention?}`; verifies the stored object digest, then sets final `deleteAt` (`null` = permanent). `422 UPLOAD_CHECKSUM_MISMATCH` deletes the object |
| POST | `/delete` | `requireAuth`, `generalLimiter`; body `{key, keyToken}`; HMAC token must match the owner and key; deletes the object and ledger row |
| POST | `/multipart`, `/multipart/part-url`, `/multipart/status`, `/multipart/complete`, `/multipart/abort` | Resumable 8 MiB multipart upload for large ciphertext (`requireAuth`); create signs a session token binding key, size, checksum and owner; parts are presigned per number; complete verifies SHA-256 before confirming |
| POST | `/burner-presigned`, `/burner-confirm` | Guest burner (`uploadLimiter` / `generalLimiter`); requires `folder: 'attachments'` and a valid `roomId` (`400 BURNER_ROOM_REQUIRED`, `409 BURNER_ROOM_TERMINATED`); 50 MB limit, `fileSize` locked in signature; confirm verifies the SHA-256 checksum with a burner-scoped `keyToken` |
| POST | `/burner-multipart`, `/burner-multipart/part-url`, `/burner-multipart/status`, `/burner-multipart/complete`, `/burner-multipart/abort` | Burner variant of the multipart flow; session token binds `roomId` and expiry |

## backup — `/api/backup`

Encrypted framed backup (`.nyxbak`) — see `docs/31`. The server only sees opaque blobs;
the object key is HMAC-derived from `(BACKUP_KEY_SECRET, userId)` with no userId in the
key, and no new DB table (one object per account, upload override).

| Method | Path | Notes |
|---|---|---|
| POST | `/presign` | `requireAuth`, `uploadLimiter`; body `{size, urlTtl?}`; 500 MB quota; needs a verified account (`403 SANDBOX_UPLOAD_RESTRICTION`); returns `{uploadUrl, key, size, urlTtl, contentType}` |
| POST | `/download-url` | `requireAuth`, `generalLimiter`; body `{urlTtl?}` → `{downloadUrl, key, urlTtl}` — used by "Retrieve from cloud" in the restore modal (404 = no backup yet) |
| DELETE | `/` | `requireAuth`, `generalLimiter`; delete account backup object → `{deleted: true}` — called by `executeLocalWipe` BEFORE `/api/auth/logout-all`, because this endpoint needs a live session |

The backup object is also deleted when the account is deleted (`DELETE /api/users/me`):
the key does not contain the userId, so the prefix filter `${userId}-` never includes it.

Honest limitation: the client-sent `size` is used as a **co-signed** `ContentLength`, so a
single PUT cannot exceed the agreed size — the same as `/api/uploads/presigned`.
Cumulative usage per account remains unaccounted for by the server (subsequent uploads
overwrite the same object); the total quota remains a matter of R2 bucket/lifecycle
policy. Rotating `BACKUP_KEY_SECRET`/`JWT_SECRET` makes the old cloud backup unfindable.

## burner — `/api/burner`

Burner Chat room status (`/drop`). Contains only one bit of information per room — no
message content, keys, or member lists.

| Method | Path | Notes |
|---|---|---|
| POST | `/rooms` | `requireAuth`, `generalLimiter`, body `{ deviceId, pqPk }` → `201 { roomId }`. Room id created **server** (128-bit); the device must belong to the caller's account (403 if not). The server stores the host bundle `{ userId, deviceId, pqPk }` **sealed** at `burner:host:<roomId>` (TTL 7 days) — `userId` from the session, never from the body. The only legal way to create a room |
| GET | `/:roomId/status` | `requireAuth` → `{ roomId, terminated, host }`. `host` = `{ userId, deviceId, pqPk }` or `null` if the host row is missing/expired. `:roomId` must match `burner_[A-Za-z0-9]{1,64}` (400 otherwise) so this endpoint cannot read other Redis keys |

Why it exists: destroy is only broadcast as a realtime event `burner:terminated` to
currently connected room members. Guests who are offline, haven't had time to
`burner:join`, or changed identity after reload would never receive it — previously `/drop`
had no way to ask, so dead rooms could still be opened. The client calls this endpoint at
`initializeFromHash` and refuses to render if `terminated: true` (plus writes local marker
`burned_<roomId>`), or if `host.userId`/`deviceId`/`pqPk` does not match the link (host
binding gateway, `AUDIT PASS 16`; link must be exactly 4 parts).

Related realtime events (KEY_SYNC): `burner:join` (ACK `{ok, terminated}`), `burner:send`
(ACK `{ok}` / `{ok:false, error:'ROOM_TERMINATED'|'ROOM_UNKNOWN'}`), `burner:reply` (ACK
`{ok, notified}`), `burner:destroy` (ACK `{ok, notified}` / `{ok:false, error:'NOT_HOST'}`).
Destination `burner:send` (userId + deviceId host) is read from the host bundle on the
server; `hostUserId`/`targetDeviceId` sent by guests are **ignored**, and rooms without
bundles answer `ROOM_UNKNOWN` instead of being forwarded to any account. `burner:destroy`
only accepts callers whose `userId` is the same as the bundle. Destroy stores the
`burner:terminated:<roomId>` marker (TTL 24 hours) before broadcasting `burner:terminated`
to members, deletes the room set, then deletes the host row. All three send events are
limited to 30/minute per sender, and guests may only mention ≤2 `targetRecipients` (guest
identities can be repeated — see `utils/guestPolicy.ts`).

## previews — `/api/previews`

Only the account-free capability route lives in the core API. Link-preview URL
fetches go to the **separate egress host** inside preview OHTTP envelopes; there
is no direct core route for a target URL.

| Method | Path | Notes |
|---|---|---|
| POST | `/token` | `requireAuth` + per-user limiter (30/min); returns `{ token, expiresInSeconds: 120 }`. Token payload has only `jti`, `iat`, `exp` (HMAC with `PREVIEW_TOKEN_SECRET`), no user/device claim. `503 PREVIEW_EGRESS_UNAVAILABLE` when `PREVIEW_TOKEN_SECRET` is missing. `Cache-Control: private, no-store` |

**Preview OHTTP edge endpoints (nginx, not core Express):**

| Method | Path | Notes |
|---|---|---|
| GET | `/api/ohttp/preview/config` | Preview egress `application/ohttp-keys` (P-256 + X-Wing with `Accept: application/ohttp-keys+xwing`); public keys only, cookies stripped |
| POST | `/api/ohttp/preview/relay` | Opaque `message/ohttp-req` envelope → `ohttp-relay-preview` on `edge` → `egress` gateway. Inner targets allowlisted to `POST /api/previews` and `POST /api/previews/image`, body limit 4 KiB, bearer preview token required |

Preview fetch failure responses are generic JSON (`Failed to extract link preview…`,
`Could not fetch preview image`) and never include the target URL or host.

## push — `/api/push`

| Method | Path | Notes |
|---|---|---|
| POST | `/link` | `requireAuth`; body `{ token }` → `{ conversationId }` belonging to the same user. Random token per delivery per subscription, 24 hour TTL on Redis; `404 PUSH_LINK_INVALID` if expired/foreign. `Cache-Control: no-store` |

## system — `/api/system`

| Method | Path | Notes |
|---|---|---|
| GET | `/status` | System status + banner (public; reads Redis `nyx:system:status`) |

## wellKnown — `/.well-known`

| Method | Path | Notes |
|---|---|---|
| GET | `/api-catalog` | RFC 9727 linkset (API discovery) |
| GET | `/openid-configuration` | OIDC discovery doc |
| GET | `/oauth-authorization-server` | OAuth server metadata |
| GET | `/oauth-protected-resource` | Protected-resource metadata |
| GET | `/mcp/server-card.json` | MCP server card |
| GET | `/agent-skills/index.json` | AI-agent skill index |

## ohttp — `/api/ohttp` (docs/45 §45.5 Phase 3, docs/10 §10.18)

The router is only installed when `OHTTP_ENABLED=1` (without it everything is 404). Body
is an opaque binary (`message/ohttp-req`), maximum 8 MB; never parses JSON. Rate limit
120/min per IP.

| Method | Path | Notes |
|---|---|---|
| GET | `/config` | `application/ohttp-keys`: all rotation slots — P-256 key ID 1 (active) + 2 if `OHTTP_NEXT_*`; with `Accept: application/ohttp-keys+xwing` returns the hybrid X-Wing collection (key IDs 3/4). `Vary: Accept`, `Cache-Control: no-store`. Public |
| POST | `/relay` | Envelope → gateway. **404 `OHTTP_RELAY_EXTERNAL`** if relay is executed by a separate process (`OHTTP_RELAY_EXTERNAL=1`, nginx → `:4100/relay`). When `OHTTP_TOKEN_MODE=off`, requires session auth + CSRF and injects the OHTTP-scoped token |
| POST | `/gateway` | Open envelope, deny targets outside the allowlist (`403 OHTTP_TARGET_NOT_ALLOWED` inside envelope), sanitize network headers, forward to loopback. Unknown key id / damaged envelope → `400 OHTTP_INVALID_REQUEST` |

Allowlist (`OHTTP_DEFAULT_ALLOWLIST`, `packages/shared/src/ohttp.ts`): `GET /api/users/search`,
`GET /api/keys/prekey-bundle/:id`, `GET /api/pir/:server/manifest`,
`POST /api/pir/:server/query`, `POST /api/groups/sync`,
`POST /api/groups/invites/claim`, `POST /api/keys/kt/search`,
`GET /api/presence/:id`, `POST /api/presence/:id/poll|typing|away`,
`POST /api/mailbox/post`, `POST /api/mailbox/pull`, `POST /api/mailbox/grant`,
`POST /api/mailbox/credential`, `POST /api/mailbox/push`, `GET /api/conversations/:id/metadata`. Body limits for
POST targets: sync 64 KB, invite claim 16 KB, KT search 4 KB, presence 8 KB,
mailbox post 1 MB, mailbox pull 64 KB, mailbox credential/grant/push 8 KiB.
JWT-only routes are not in the allowlist.

**Preview gateway allowlist** (`OHTTP_PREVIEW_ALLOWLIST`, separate from the default):
`POST /api/previews`, `POST /api/previews/image`; both 4 KiB body limit. These paths
are **not** in `OHTTP_DEFAULT_ALLOWLIST` and the core `/api/ohttp/gateway` cannot
fetch previews; the preview egress owns separate `PREVIEW_OHTTP_*` keys. See
docs/10 §10.25.

## pir — `/api/pir` (docs/42, docs/10 §10.19)

The router is only installed if `PIR_ENABLED=1`. The server proxies opaque bytes to two
XOR-PIR loopback sidecars (`PIR_SERVERS`, minimum 2 — fewer fails boot) and verifies the
manifest's ML-DSA-65 signature; there is no PIR crypto in Node. Auth: `requireAuth`
(accepts the OHTTP-scoped token on these allowlist targets).

| Method | Path | Notes |
|---|---|---|
| GET | `/:server/manifest` | Without `?shard=` → summary (`suite`, `shardCount`, `epoch`); with `?shard=` → `{manifest, signature}`. Errors: `404 PIR_SERVER_UNKNOWN`, `400 PIR_SHARD_INVALID`, `404 PIR_SHARD_UNKNOWN`, `502 PIR_MANIFEST_INVALID`, `503 PIR_UNAVAILABLE` |
| POST | `/:server/query?shard=` | Opaque binary body (`application/octet-stream`, ≤64 KB, length = `pirShareLen`). Errors: `400 PIR_SHARD_INVALID`/`PIR_QUERY_REQUIRED`/`PIR_QUERY_INVALID`, `404 PIR_SERVER_UNKNOWN`/`PIR_SHARD_UNKNOWN`, `503 PIR_UNAVAILABLE`. CSRF skipped only when the request carries no session cookie |

Suite `xor-pir-v1` (v2 records are `ix`, 3 candidate slots per index). Shards are built by
`pir:snapshot`/the dirty-refresh job and hot-swapped via `/admin/rebuild` without
restarting.

## Misc

| Method | Path | Notes |
|---|---|---|
| GET | `/api/csrf-token` | Returns `{csrfToken}` and sets the `x-csrf-token` cookie |
| GET | `/health` | `{"status":"ok"}` — no DB dependency |
| GET | `/health/live` | `{"status":"live"}` — liveness |
| GET | `/health/ready` | `{"status":"ready"}` or `503 {"status":"unready"}` — checks Redis `ping` + Postgres `SELECT 1`; failure names only in server logs |
