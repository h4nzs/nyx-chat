# 12 — API Reference (complete catalog)

Base URL: `https://api.nyx-app.my.id/api`. All request bodies are JSON (limit 1MB; uploads 1MB). Cookies: `at` (access, 15m) and `rt` (refresh, 30d), HttpOnly. CSRF: header `CSRF-Token` for non-GET when cookies are used. Most routes require `requireAuth` (cookie or `Authorization: Bearer`).

Conventions: `:id` = CUID, keys are base64url, ciphertexts are opaque strings. Responses are JSON; errors use `{ "error": "..." }`.

**Client version header (R2, 2026-10-15).** Every REST call from the web app sends `x-nyx-client-version: <build version>`. When the operator sets `MIN_CLIENT_VERSION`, a request from an older client is rejected **before CSRF and before any route** with:

```http
426 Upgrade Required
{ "error": "CLIENT_TOO_OLD", "message": "...", "clientVersion": "3.0.0", "minimumVersion": "3.1.0" }
```

The gate is **off when `MIN_CLIENT_VERSION` is unset**, and a request **without** the header passes (clients shipped before 3.0.0 do not send it) — see `docs/10` §10.14. With `CLIENT_VERSION_REQUIRE_MUTATIONS=1` that leniency applies to reads only: a **mutation** (`POST`/`PUT`/`PATCH`/`DELETE`) with no readable version header is rejected as well:

```http
426 Upgrade Required
{ "error": "CLIENT_VERSION_REQUIRED", "message": "...", "minimumVersion": "3.1.0" }
```

`GET /health` is never gated.

---

## auth — `/api/auth`

| Method | Path | Auth | Body / Notes |
|---|---|---|---|
| POST | `/register` | public (authLimiter + Turnstile) | `{usernameHash, password, encryptedProfile?, pqPublicKey, signingKeyV2, encryptedPrivateKeys?, deviceName?, turnstileToken?}` + headers `X-Nyx-Fingerprint`, `X-Nyx-Installation-Id` → `{user, accessToken, deviceId}`. `pqPublicKey` = X-Wing 1.216 B, `signingKeyV2` = ML-DSA-65 1.952 B |
| POST | `/login` | public (authLimiter) | `{usernameHash, password, pqPublicKey?, signingKeyV2?, encryptedPrivateKey?, deviceName?, deviceId?}` + fingerprint/installation headers → `{user, accessToken, deviceId, encryptedPrivateKey?}` |
| POST | `/refresh` | cookies `rt` | Rotates tokens → `{accessToken}`. Replay is classified (dead family → 401 without alarm; direct successor retry in `REFRESH_REPLAY_GRACE_MS` → resume; original replay → family revived + `force_logout` scoped `deviceId`) |
| POST | `/logout` | cookie | Revokes the refresh family, clears cookies |
| POST | `/logout-all` | requireAuth | Revokes all sessions of the user + Redis `active_device` |
| GET | `/recover/challenge` | public | Recovery challenge for an identifier |
| POST | `/recover` | public | Recovery with signature + new password |
| GET | `/webauthn/register/options` / POST `/webauthn/register/verify` | requireAuth | Passkey registration |
| GET | `/webauthn/login/options` / POST `/webauthn/login/verify` | public | Passkey login (returns `encryptedPrivateKey` when the device is recognized) |
| POST | `/link/claim` | public (authLimiter) | New device scans QR: `{token, pqPublicKey, signingKeyV2, encryptedPrivateKey, deviceName?, linkTag}` + fingerprint/installation header **new device** → `{pendingId}`. One-time use token; `linkTag` = secret MAC of QR fragment over public key (old device verifies it before approve). Older devices accept `auth:linking_request` |
| GET | `/link/status/:pendingId` | public (authLimiter) | `{state: 'pending'\|'approved'\|'expired', history: 'none'\|'preparing'\|'ready'}` — new device polls; `history` only means when `approved` |
| POST | `/link/approve` | requireAuth | `{pendingId, expectHistory?}` → `{ok, deviceId}`. Create Device row for keys registered during claim + KT log entry. Only the owner's account is pending. `expectHistory: true` marks new device for **waiting** history archive before `complete` (`docs/40`) |
| POST | `/link/deny` | requireAuth | `{pendingId}` → `{ok}`; state deleted |
| GET | `/link/history/limits` | requireAuth (legacy devices) | `{maxBytes, verified}` — same effective quota as presign enforcement; client checks archive size before uploading |
| POST | `/link/history/presign` | requireAuth (legacy devices, ≤30 min) | `{deviceId, size}` → `{uploadUrl, size, urlTtl}`. Tier quota; Unverified accounts are limited to 25 MB. `404` if `LINK_HISTORY_ENABLED=off` |
| POST | `/link/history/ready` | requireAuth (legacy devices) | `{deviceId, size, digest, records, sealedKey, signature, signingKeyV2}` → `{ok}`. `size` must be the same as presign; `sealedKey` = archive key sealed to the new X-Wing device; `signature` = ML-DSA-65 on the manifest, `signingKeyV2` must be the same as the uploading device key |
| POST | `/link/history/abort` | requireAuth (legacy devices) | `{deviceId}` → `{ok}`; clear intent/presign/state + R2 objects |
| GET | `/link/history` | requireAuth | New device: `{state:'none'}` or `{state:'ready', size, digest}` |
| POST | `/link/history/download` | requireAuth | New device: `{downloadUrl, sealedKey, size, digest, urlTtl}`; does not burn state (import can be retried) |
| POST | `/link/history/consume` | requireAuth | `{digest}` → `{deleted, existed}`; deletes R2 + state object (one time use). Idempotent |
| POST | `/link/complete` | public (authLimiter) | `{pendingId, password}` → `{deviceId, usernameHash}`. Passwords are verified **before** the state is burned (typos do not consume QR). **No** issue token: client continues `POST /login` (password + local key) so there is only one session path |
| GET | `/pow/challenge` | requireAuth | PoW challenge for trust verification |
| POST | `/pow/verify` | requireAuth | Submit PoW solution → verified tier |
| GET | `/transport-ticket` | requireAuth | Short-lived ticket for WebTransport connect |
| POST | `/burner` | public | Create a burner guest session (`burnerLimiter`: 30/jam per IP) |
| POST | `/ohttp-token` | requireAuth + CSRF | The 120 sec bearer token, `scope=ohttp`, is only valid for OHTTP allowlist targets; placed **in an envelope** (cookie `HttpOnly` cannot be read by JS). `404` if `OHTTP_ENABLED` is empty |

## users — `/api/users`

| Method | Path | Notes |
|---|---|---|
| GET | `/me` | Own profile (opaque encryptedProfile) |
| PUT | `/me` | Update `{encryptedProfile?, autoDestructDays?}` → returns updated user + emits `user:updated` |
| POST | `/me/complete-onboarding` | Set `hasCompletedOnboarding` |
| POST | `/me/logout` | Revoke own refresh token, blacklist the access-token JTI (Redis `revoked_jti:`), clear cookies |
| DELETE | `/me` | Delete account (`{password}`) → delete all R2 objects via ledger `UploadedObject` + cloud backup, then KICK. The key list is no longer accepted from the client |
| GET | `/me/devices` | List own devices |
| DELETE | `/me/devices/:deviceId` | Remove a device |
| GET | `/me/blocked` | List blocked users |
| GET | `/search?q=<hash>` | Search by usernameHash (blind index). Only hashes accepted: 43-char base64url (Argon2id) or 64-hex (index OPRF/legacy) — raw value rejected `400 INVALID_IDENTIFIER_HASH` |
| POST | `/search/oprf` | OPRF evaluation: `{blinded}` (32 bytes base64url) → `{suite, evaluated}`. Public + CSRF; `503 PIR_OPRF_DISABLED` if `PIR_OPRF_ENABLED` is empty. Client calculated final index (`docs/35` Phase 4a) |
| GET | `/:id` | Public profile + latest device public keys (for safety numbers) |
| POST | `/:id/block` / DELETE `/:id/block` | Block / unblock |

## conversations — `/api/conversations`

| Method | Path | Notes |
|---|---|---|
| POST | `/` | Create (1:1 or group). Group create **must** carry `adminSecretHash` (SHA-256 hex of the admin capability token) — missing → 400. Sandbox: 3/day for unverified → `SANDBOX_LIMIT` |
| GET | `/sync?ids=…` | Fetch conversations **by id** (Opaque Mailbox), filtered to conversations for which the user has proof of being a participant — groups only via membership row, 1:1 via membership/SessionKey/receipt row. ID without proof will not be returned. Token-first discovery moves to `POST /api/groups/sync` (no cookies/JWT, see section `groups`) |
| GET | `/:id` | Single conversation — mandatory proof of server participation; non-participant (or unknown id) → **404** |
| PUT | `/:id/details` | Update `{encryptedMetadata}` — requires `X-Group-Token` (member blind auth) **and** `X-Admin-Token` (checked against `adminSecretHash` via `requireAdminCapability`; NULL hash = fail-closed) |
| POST | `/:id/participants` | Broadcast participant add intent (blind) |
| DELETE | `/:id/participants/:userId` | **Admin-only** (`X-Admin-Token`): removes member and atomically rotates group auth secret; returns `{ authSecret }` for encrypted metadata redistribution |
| DELETE | `/:id/leave` | Leave group (blind token) |
| POST | `/:id/pin` | Pin/unpin conversation |
| POST | `/:id/key-rotation` | Request sender-key rotation — requires `X-Admin-Token` (fail-closed when `adminSecretHash` is NULL) |
| DELETE | `/:id/group` | **Admin-only purge** (`X-Admin-Token`): deletes the conversation + messages + delivery tokens, emits `conversation:deleted`; 409 `MEMBERS_REMAIN` while non-owner delivery tokens still exist |
| DELETE | `/:id` | Delete/hide conversation |

## groups — `/api/groups` (token-first, no cookies/JWT)

The router is installed **before** the CSRF layer (`app.ts`): all endpoints are authenticated
possession token in the body, or capability admin (`X-Admin-Token`) in the header. No
there is a handler that writes/reads `userId` (`docs/37` §37.3).

| Method | Path | Notes |
|---|---|---|
| POST | `/sync` | Anonymous discovery: `{tokens[], ids?, proofs?}` → `{conversations, memberships, unknown}`. `proofs` = Privacy Pass token (one token = one sync, bound to `conversationId`). `PP_SYNC_REQUIRED=1` → 403 `PP_PROOF_REQUIRED` without valid proof. Allowlist OHTTP: `POST` (body ≤ 64 KB) |
| POST | `/token/refresh` | `{token}` (member token) → `{expiresAt, epoch}`; 410 `TOKEN_STALE` when the era is over |
| POST | `/:id/mailbox` | `{token, items[{kind,tag?,payload}]}` — ≤32 item, payload base64url ≤8 KB, kind ∈ `KEY_REQUEST\|KEY_ENVELOPE\|META\|COVER` → 201 `{written, epoch}` |
| POST | `/:id/mailbox/pull` | `{token, cursor?, limit?}` → `{epoch, items, nextCursor, truncated}` (filter era + TTL 7 hari, ≤200 item) |
| GET | `/:id/epoch` | Admin capability → `{epoch, rotatedAt, createdAt, messageSeq}` — basis for PCS rotation decisions at clients (`docs/37` §37.3.6) |
| POST | `/:id/epoch` | Admin capability → token group rotation `{token, epoch, expiresAt}`; Raw tokens are only returned to capability holders |
| DELETE | `/:id/membership` | Revoke by token holder: delete own row (epoch **not** up) |
| POST | `/pp/issue` | `{groupToken, memberToken, commitments[]}` → `{accepted, suite}`; client sends `SHA-256(token)`, server stores commit HMAC (no raw token) |
| POST | `/pp/redeem` | `{conversationId, tokens[]}` → `{accepted, spent, invalid}`; 403 if nothing received |

## messages — `/api/messages`

| Method | Path | Notes |
|---|---|---|
| GET | `/:conversationId?limit=250` | Pending store-and-forward messages (last 14 days). Auth (`requireAuth`) **plus server participant proof** (UHC row / SessionKey / receipt); non-participants → **404**, not 403, so as not to become an oracle of existence. See `docs/03` §3.7.1 (D2) |
| POST | `/` | Send (blind relay): `{conversationId, content, sessionId?, tempId?, expiresIn?, isViewOnce?, targetRecipients? (≤500; ≤2 untuk GUEST)}`. Unknown conversation → **404** (was 500) |
| DELETE | `/:id` | Blind delete — header `X-Delete-Token` must match `deleteSecret` (constant-time); `?r2Key=` cleans the R2 blob |

## keys — `/api/keys`

| Method | Path | Notes |
|---|---|---|
| POST | `/prekey-bundle` | Upload own v2 bundle: `{pqIdentityKey, signedPreKey:{pqKey}, signingKeyV2, signatureV2, encryptedPrivateKeys?, usernameHash?}` — `pqIdentityKey`/`pqKey` = X-Wing 1.216 B, `signatureV2` = ML-DSA-65 over the bundle transcript; also keeps the server's device copy in sync and, with `usernameHash?` (raw identifier), writes a key rotation to the KT log (`docs/30` §30.5 WS-A) |
| GET | `/prekey-bundle/:userId` | Fetch a user's bundle (Redis-cached 1h). Default consumes one OTPK atomik; `?otpk=read` returns identity + signed pre-key only (PIR/preview) |
| POST | `/prekey-bundles` | Batch fetch (≤50 users); consumes one OTPK per device |
| POST | `/public-keys` | Batch public keys (≤50 users) → `{pqPublicKey, signingKeyV2}` per device |
| POST | `/upload-otpk` | Refill one-time prekeys: `{keys:[{keyId, pqPublicKey}]}` (≤100, stored as one page per request; `pqPublicKey` = X-Wing) |
| GET | `/count-otpk` | Remaining OTPK count |
| DELETE | `/otpk` | Reset OTPKs |
| GET | `/initial-session/:conversationId/:sessionId` | Initial session key for a conversation → `{initiatorSigningKeyV2}` |
| GET | `/turn` | Cloudflare TURN credentials (WebRTC) |

## sessionKeys — `/api/session-keys`

| Method | Path | Notes |
|---|---|---|
| GET | `/:conversationId/devices/:deviceId` | Fetch relayed session keys |
| POST | `/:conversationId/ratchet` | Distribute ratchet key material (blind) |

## sessions — `/api/sessions`

| Method | Path | Notes |
|---|---|---|
| GET | `/` | List active sessions (UA-parsed) |
| DELETE | `/:jti` | Revoke a session — revokes the whole token family + Redis blacklist |

## stories — `/api/stories`

| Method | Path | Notes |
|---|---|---|
| POST | `/` | Create story. Body `{encryptedPayload (≤256 KB), mediaObjectKey?}`; `mediaObjectKey` must be owned by the user (ledger R2). Quota 20 stories/24 hours per account |
| GET | `/:id` | Fetch story |
| GET | `/user/:userId` | List a user's active stories |
| DELETE | `/:id` | Delete story + R2 media object |

## uploads — `/api/uploads`

| Method | Path | Notes |
|---|---|---|
| POST | `/presigned` | R2 presigned upload URL (`uploadLimiter`). Body: `fileType: application/octet-stream`, `folder`, `fileSize` (bytes) — **`fileName` is not used/requested**. `fileSize` **required**: the number is used as co-signed `ContentLength` (`X-Amz-SignedHeaders`), so R2 rejects larger/smaller bodies — 5 MB avatar/group limit, 100/500 MB attachments (FREE/SUBSCRIBER) |
| POST | `/burner-presigned` | Presigned upload for guest burner (no account); 50 MB limit, `fileSize` is also locked in signature |

## backup — `/api/backup`

Encrypted framed backup (`.nyxbak`) — see `docs/31`. The server only sees opaque blobs; HMAC derived object key from `(BACKUP_KEY_SECRET, userId)` with no userId in the key, and no new DB table (one object per account, upload override).

| Method | Path | Notes |
|---|---|---|
| POST | `/presign` | Presigned PUT URL (`uploadLimiter`); body `{ size, urlTtl? }`; FREE quota 100 MB / SUBSCRIBER 500 MB; need a verified account |
| POST | `/download-url` | Presigned GET URL (`generalLimiter`); body `{ urlTtl? }` — used "Retrieve from cloud" button in modal restore (404 = no backup yet) |
| DELETE | `/` | Delete account backup object (`generalLimiter`) — called `executeLocalWipe` BEFORE `/api/auth/logout-all`, because this endpoint needs a live session |

The backup object is also deleted when the account is deleted (`DELETE /api/users/me`, step 1b): the key does not contain the userId, so the prefix-based attachment filter `${userId}-` never includes it.

An honest limitation: the client-sent `size` is used as a **co-signed** `ContentLength`, so a single PUT cannot exceed the agreed size (R2 rejects bodies of different lengths) — the same as `/api/uploads/presigned`. Cumulative usage per account remains unaccounted for by the server (subsequent uploads overwrite the same object); The total quota remains a matter of R2 bucket/lifecycle policy. The `BACKUP_KEY_SECRET`/`JWT_SECRET` rotation means that the old cloud backup can no longer be found.

## burner — `/api/burner`

Burner Chat room status (`/drop`). Contains only one bit of information per room — no message content, keys, or member lists.

| Method | Path | Notes |
|---|---|---|
| POST | `/rooms` | requireAuth(`generalLimiter`), body `{ deviceId, pqPk }` → `201 { roomId }`. Room id created **server** (128-bit); the device must belong to the caller's account (403 if not). The server stores the host bundle `{ userId, deviceId, pqPk }` **sealed** at `burner:host:<roomId>` (TTL 7 days) — `userId` from the session, never from the body. The only legal way to create a room |
| GET | `/:roomId/status` | requireAuth(`generalLimiter`) → `{ roomId, terminated, host }`. `host` = `{ userId, deviceId, pqPk }` (same value as already in the link, so no new data is open) or `null` if the host row is missing/expired. `:roomId` must be in the form `burner_[A-Za-z0-9]{1,64}` (400 if not) so that this endpoint cannot be used to read other Redis keys |

Why it exists: destroy is only broadcast as a realtime event `burner:terminated` to currently connected room members. Guests who are offline, haven't had time to `burner:join`, or have changed their identity after reloading will never receive it — previously the `/drop` page didn't even have a way to ask, so dead rooms could still be opened (even after refreshing). The client calls this endpoint at `initializeFromHash` and refuses to render if `terminated: true` (plus writes local marker `burned_<roomId>`), or if `host.userId`/`deviceId`/`pqPk` does not match the link (host binding gateway, `AUDIT PASS 16`; link must be exactly 4 parts).

Related realtime events (KEY_SYNC): `burner:join` (ACK `{ok, terminated}`), `burner:send` (ACK `{ok}` / `{ok:false, error:'ROOM_TERMINATED'|'ROOM_UNKNOWN'}`), `burner:reply` (ACK `{ok, notified}`), `burner:destroy` (ACK `{ok, notified}` / `{ok:false, error:'NOT_HOST'}`). Destination `burner:send` (userId + deviceId host) is read from the host bundle on the server; `hostUserId`/`targetDeviceId` sent by guests were **ignored**, and rooms without bundles were answered `ROOM_UNKNOWN` instead of being forwarded to any account. `burner:destroy` only accepts callers whose `userId` is the same as the bundle — all guests hold the roomId of the link, so roomId alone is not proof of host. Destroy stores the `burner:terminated:<roomId>` TTL 24 hours before broadcasting `burner:terminated` to members, deletes the room set, then deletes the host row. All three send events are limited to 30/minute per sender, and guests may only mention ≤2 `targetRecipients` (guest identities can be repeated — see `utils/guestPolicy.ts`).

## previews — `/api/previews`

| Method | Path | Notes |
|---|---|---|
| POST | `/` | Link preview metadata: `{ url, title, description, image, siteName }` (`image` is an absolute http(s) URL or `null`) |
| POST | `/image` | Proxied image preview (URL in body; response `private, no-store`). Targets must resolve to a public address and be a raster image (`image/png`, `image/jpeg`, `image/gif`, `image/webp`, `image/avif`) — anything else, SVG included, is rejected with 400 and never echoed back with the target's `Content-Type` |

## push — `/api/push`

| Method | Path | Notes |
|---|---|---|
| POST | `/link` | Swap the opaque token from the notification (`pushToken`) to `{ conversationId }` belonging to the same user. Random token per delivery per subscription, 24 hour TTL on Redis; 404 `PUSH_LINK_INVALID` if expired/foreign. |

## subscriptions — `/api/subscriptions`

| Method | Path | Notes |
|---|---|---|
| POST | `/create-crypto-transaction` | NOWPayments transaction (requireAuth) |
| POST | `/nowpayments-webhook` | NOWPayments IPN (HMAC, constant-time). Idempotent per `payment_id`; 503 `WEBHOOK_NOT_CONFIGURED` if `NOWPAYMENTS_IPN_SECRET` is empty |

## admin — `/api/admin`

| Method | Path | Notes |
|---|---|---|
| GET | `/system-status` | VPS metrics (RAM/CPU/uptime) — `requireAuth` + `requireAdmin` |
| GET | `/banned-users` | List banned users |
| GET | `/reports?limit=` | Report console operator: opens sealed report details (reporter/respondent/title/content), max 100 |
| POST | `/ban` | Ban user (invalidates ban cache, KICKs) |
| POST | `/unban` | Unban (invalidates ban cache) |

## reports — `/api/reports`

| Method | Path | Notes |
|---|---|---|
| POST | `/` | Report a bug `{title, description}`. Details are kept sealed; Discord accepts opaque reportIds only |
| POST | `/user` | Report a user `{reportedUserId, reason?}`. Details are kept sealed; Discord accepts opaque reportIds only |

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

## ohttp — `/api/ohttp` (docs/35 Phase 3, docs/10 §10.18)

The router is only installed when `OHTTP_ENABLED=1` (without it everything is 404). Body is an opaque binary (`message/ohttp-req`), maximum 8 MB; never parses JSON.

| Method | Path | Notes |
|---|---|---|
| GET | `/config` | `application/ohttp-keys`: all rotation slots (key ID 1 is active, ID 2 if `OHTTP_NEXT_*` is filled). Public |
| POST | `/relay` | Envelope → gateway. **404 `OHTTP_RELAY_EXTERNAL`** if relay is executed by separate process (`OHTTP_RELAY_EXTERNAL=1`, nginx → `:4100/relay`) |
| POST | `/gateway` | Open envelope, deny targets outside allowlist (`403 OHTTP_TARGET_NOT_ALLOWED` inside envelope), sanitize network headers, pass to loopback. Unknown key id / damaged envelope → `400 OHTTP_INVALID_REQUEST` |

Rate limit 120/min per IP. Allowlist default: `GET /api/users/search`, `GET /api/keys/prekey-bundle/:id`, `GET /api/pir/:server/manifest`, `POST /api/pir/:server/query`, `POST /api/groups/sync`, `POST /api/keys/kt/search` (body limit 64 KB).

## pir — `/api/pir` (docs/42, docs/10 §10.19)

The router is only installed if `PIR_ENABLED=1`. The server simply proxies the bytes to two XOR-PIR loopback sidecars (`PIR_SERVERS`, minimum 2 — less than that boot fails) and verifies the manifest's ML-DSA-65 signature; there is no PIR crypto on the Node.

| Method | Path | Notes |
|---|---|---|
| GET | `/:server/manifest` | requireAuth. Without `?shard=` → summary (`shardCount`, `epoch`); with `?shard=` → manifest shard + signature. `404 PIR_SERVER_UNKNOWN`/`PIR_SHARD_UNKNOWN`, `502 PIR_MANIFEST_INVALID`, `503 PIR_UNAVAILABLE` |
| POST | `/:server/query?shard=` | requireAuth + opaque binary (`application/octet-stream`, as long as `pirShareLen`). Sent **via OHTTP** with a scoped token; CSRF is skipped only if the request does not carry a session cookie |

Suite `xor-pir-v1` (v2 records are `ix`, 3 candidate slots per index). The shard was built `pir:snapshot` and hot-swapped via `/admin/rebuild` without restarting.

## Misc

| Method | Path | Notes |
|---|---|---|
| GET | `/api/csrf-token` | Returns CSRF token (public) |
| GET | `/health` | `{"status":"ok"}` — no DB dependency |
