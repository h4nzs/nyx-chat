# 22 — Backend Reference (Express API)

A complete inventory of `server/src`. Feature-level behavior is in `14`–`20`; the endpoint catalog is `12-api-reference.md`; this is the "what lives where" map.

## 22.1 Boot & config

| File | Role |
|---|---|
| `src/index.ts` | Redis connect (awaited) → dynamic-import `app.ts`, `redisBridge`, sweepers → listen(4000) |
| `src/config.ts` | `env` object (port, cors, secrets, R2, VAPID, CF TURN…); CSRF_SECRET trim; prod JWT guard |
| `src/app.ts` | Express app: CORS, helmet/CSP, compression, CSRF (`csrf-csrf` keyed per `x-nyx-installation-id`), rate limiters, `/api/csrf-token`, `/health`, error handler |

## 22.2 Route modules (`routes/`, 24)

| Module | Mount | Notable endpoints |
|---|---|---|
| `linkHistory.ts` | `/api/auth/link/history` | one-time history archive for output device `/link`: upload/download + `limits` (docs/40) |
| `auth.ts` | `/api/auth` | `transport-ticket`, `register`, `login`, `burner`, `refresh`, `recover`(+challenge), `logout`/`logout-all`, `pow/challenge`+`verify`, `webauthn/register/*`, `webauthn/login/*` |
| `users.ts` | `/api/users` | `me`, `me/devices`, `me/blocked`, `:id/block`, `me/complete-onboarding`, `me` (DELETE account), `search`, `:id` |
| `conversations.ts` | `/api/conversations` | `sync`, create, `:id`, `:id/details`, `:id/participants`, `:id/leave`, `:id/group` (DELETE — admin purge), `:id` (DELETE), `:id/pin`, `:id/key-rotation` |
| `messages.ts` | `/api/messages` | `:conversationId` (pending fetch), `POST /` (blind send), `:id` (DELETE blind) |
| `keys.ts` | `/api/keys` | `prekey-bundle`, `upload-otpk`, `count-otpk`, `otpk` (DELETE), `prekey-bundle/:userId`, `public-keys`, `prekey-bundles`, `initial-session/...`, `turn` |
| `sessionKeys.ts` | `/api/session-keys` | `:conversationId/devices/:deviceId`, `:conversationId/ratchet` |
| `sessions.ts` | `/api/sessions` | list, `:jti` (DELETE revoke) |
| `burner.ts` | `/api/burner` | `:roomId/status` (room RAM-only, no account) |
| `stories.ts` | `/api/stories` | create, `:id` (DELETE); no story read/list routes (E2EE delivery) |
| `uploads.ts` | `/api/uploads` | `presigned`, `burner-presigned`, `groups/:id/avatar` |
| `previews.ts` | `/api/previews` | `POST /token` (account-free 120 s preview capability; no target URL) |
| `system.ts` | `/api/system` | `status` |
| `wellKnown.ts` | `/.well-known` | `api-catalog`, `openid-configuration`, `oauth-*`, `mcp/server-card.json`, `agent-skills/index.json` |
| `groups.ts` | `/api/groups` | `POST /sync` (token in body, no cookie/JWT — only write path allowed via OHTTP), mailbox/epoch, `tokens` |
| `callTokens.ts` | `/api/call-tokens` | `POST /` issue, `POST /resolve` (random token → session, userId never enveloped) |
| `ktQuery.ts` | `/api/keys/kt` | KT proof proxy (protobuf base64url, no parsing in Node) |
| `backup.ts` | `/api/backup` | client encrypted archive (header + chunk), R2 |
| `ohttp.ts` | `/api/ohttp` | `GET /config` (`application/ohttp-keys`), `POST /relay` (404 if `OHTTP_RELAY_EXTERNAL=1`), `POST /gateway` — docs/10 §10.18 |
| `pir.ts` | `/api/pir` | `GET /:server/manifest`, `POST /:server/query` — opaque byte proxy to two XOR-PIR sidecars (`PIR_SERVERS` ≥ 2); not installed without `PIR_ENABLED=1` (docs/42, docs/10 §10.19) |

## 22.3 Middleware (`middleware/`, 4)

| File | Middleware |
|---|---|
| `auth.ts` | `requireAuth` (cookie `at` / Bearer; JTI blacklist; sets `req.user`/`req.deviceId`). Tokens with `scope=ohttp` (120 sec) are only accepted for OHTTP allowlist targets (`utils/ohttpToken.ts`), so tokens from the envelope cannot be used to mutate/send anything. `verifyAuth` |
| `rateLimiter.ts` | `generalLimiter` (300/15m), `authLimiter` (20/d), `uploadLimiter` (20/d), `presenceLimiter` (2400/15m, owns `/api/presence` which `generalLimiter` skips) — RedisStore, key = `clientIpTag(req)` (HMAC pepper over client address, **not** raw IP — `docs/10` WS-H) |
| `clientVersion.ts` | `clientVersionGate` — read header `x-nyx-client-version`, reject with 426 `CLIENT_TOO_OLD`/`CLIENT_VERSION_REQUIRED` |

## 22.4 Network bridge (`network/redisBridge.ts`, 400 L)

- Subscribes `nyx:upstream:*`, publishes `nyx:downstream`.
- Senders: `sendToUser`, `sendJsonToUser`, `emitEventToUser` (wraps named events as `KEY_SYNC {event,data}`), `emitEventToUsers`, `broadcastToUsers`.
- Opcode handlers: `CHAT_MESSAGE` (inbound-only), `KEY_SYNC` (`handleKeySync` — big event switch), `WEBRTC_SIGNAL`/`WEBRTC_ICE` (`handleWebRtcRelay`), `AUTH` (single-device + hardware binding), `99` disconnect. Presence/typing no longer have an opcode: they use the token-scoped REST long poll (`routes/presence.ts`).
- `handleKeySync` events: `session:request_key`, `session:fulfill_response`, `messages:distribute_keys` (explicit ACK error — legacy path removed), `group:request_key`, `group:fulfilled_key`, `metadata:updated`, `auth:request_linking_qr` (used `LinkDeviceModal` → `auth:linking_qr_ready`; approval via REST `/api/auth/link/*`, see docs/14 §14.10), `message:unsend`, `push:subscribe`/`unsubscribe`/`verify` (docs/44 G, one-time challenge), `burner:*`, `message:*` status events. (`migration:*` was removed 2026-10-29 with the QR vault transfer.) (`session:request_missing` was removed: no sender, no listener.)
- `checkRateLimit` (atomic Lua), `isActiveDeviceAllowed` (60 s cache), `sendAck`. Data buckets live in the handlers (`CHAT_RATE_LIMIT`/`ACK_RATE_LIMIT`); presence/typing use the token-keyed `presence` bucket in `routes/presence.ts`. The WSS gateway and WT path share the remaining handler counters — see `realtime/gateway.ts` (no local buckets) and `tests/gatewayParity.test.ts`.

## 22.5 Utilities (`utils/`, 80) & lib (`lib/`, 3)

The table below highlights helpers that set security limits; `ls server/src/utils` is the complete list (80 files, including `privacyPass`, `groupMailbox`/`groupSync`/`groupTokens`, `keyCustody`, `atRestSecrets`, `syncProofs`, `searchOprf`, `ohttpToken`, `allowedOrigin`, `uploadLimits`, `releaseJitter`, `transportCapability`).

| File | Purpose |
|---|---|
| `errors.ts` | `ApiError` |
| `atRestSecrets.ts` | `sealAtRest`/`openAtRest`/`credentialTokenMatches`/`hashCredentialToken` — deterministic sealing of `NYX_AT_REST_PEPPER` (docs/28 Tier 0) |
| `routingIdentity.ts` | `routingIdentity`/`routingCandidates`/`upsertMembership`/`findMembership`/`deleteMembership`/`purgeSealedUserRows` — sealed routing & membership columns |
| `senderIdentity.ts` | sender identity at rest (docs/28 Tier 4) |
| `temporalBucket.ts` | `messageTimeBucket` (15 minutes) for `createdAt`/`expiresAt`/`MessageStatus.updatedAt` |
| `messageSequence.ts` | `seq` per-conversation (ordering & pagination cursor) |
| `authGate.ts` | One JTI blacklist rule (used REST `requireAuth` **and** realtime gateway) |
| `ohttpToken.ts` | OHTTP carriage token (scope/aud `ohttp`, 120 sec) + `isOhttpScopeRequestAllowed` (same allowlist as gateway) |
| `searchOprf.ts` | OPRF server key from at-rest pepper + `searchOprfIndexForIdentifier` (fill in `User.oprfIndex` when registering/logging in) |
| `groupAccess.ts` | Group path authorization: add/kick member, leave, details, key rotation, purge (`BLIND_AUTH_REQUIRED` / `ADMIN_AUTH_REQUIRED` / `MEMBERS_REMAIN`) |
| `adminCapability.ts` | `hashAdminToken`/`isAdminTokenValid` (SHA-256, constant-time, NULL hash = fail-closed) |
| `keyBundle.ts` | Prisma device mapping → `IDeviceTemplate`/public bundle |
| `sessionKeys.ts` / `sessionRevocation.ts` | Blind relay session key; session revocation (ownership 404, family, blacklist TTL) |
| `encryptedKeysSync.ts` | Latest copy of `encryptedPrivateKey` when bundle uploaded |
| `otpkQuota.ts` | Daily OTPK quota per pair (Lua INCR+EXPIRE, fail-closed) |
| `registrationGuard.ts` | Anti-abuse multilevel registration without PII (HMAC-enabled IP + per installation) |
| `clientIp.ts` | Spoof-proof client IP (Cloudflare proxy/tunnel) |
| `powIdentity.ts` | Rate-state PoW (Verification gate) |
| `redisIdentity.ts` | `identityKey`/`identityTag` — tagged Redis key, no raw userId |
| `redisResilience.ts` | `checkRateLimit` on top of the given Redis client |
| `conversationPresence.ts` / `realtime/presenceHub.ts` | Conversation-token presence/typing; opaque readerTags only, Redis pub/sub for multi-replica long polls |
| `metrics.ts` / `metricsEndpoint.ts` | Event-only metric declarations + exporter `/metrics` loopback |
| `dumpAudit.ts` | DB dump analysis (pure, without DB) is used `scripts/privacy-dump-audit.ts` |
| `groupMetadataBlob.ts` | Sanitize group metadata blobs without author identity |
| `backupObject.ts` | Account backup R2 object key (HMAC, no userId) |
| `turnCredentials.ts` | Time-limited TURN credentials (coturn `static-auth-secret`) |
| `jwt.ts` | `signAccessToken` (15m), `signTransportTicket` (15s), `verifyJwt`, `newJti`, `refreshExpiryDate` (30d) |
| `logger.ts` | `sanitizeForLog` (log-injection scrub) |
| `password.ts` | argon2id `hashPassword`/`verifyPassword` (32 MB / 3 iter) |
| `validate.ts` | `safeEqualStrings` (constant-time), `zodValidate` |
| `mappers.ts` | `toRawServerMessage`, `toConversation`, `toParticipant`, `hoistKeys`, `hoistConvoKeys` — relay payloads must NOT duplicate `content` into `ciphertext` |
| `r2.ts` | `s3Client`, `getPresignedUploadUrl`, `deleteR2File(s)` |
| `secureLinkPreview.ts` | SSRF-safe link preview + image fetch (used by `egress` gateway) |
| `egress/token.ts` | HMAC preview capability token (`jti/iat/exp` only, no user claim) |
| `egress/config.ts` | Preview egress config: separate `PREVIEW_OHTTP_*` keys + internal token + allowlist |
| `egress/previewGateway.ts` | Preview OHTTP dispatcher: token verify, per-token cap, metadata/image fetch, no URL logging |
| `egress/server.ts` | Standalone `preview-egress` process (`/healthz`, `/config`, `/gateway`); no Postgres/Redis/JWT |
| `sendPushNotification.ts` | VAPID per-device encrypted push |
| `sessionKeys.ts` | `relaySessionKeys` (blind relay); the gate is `sessionKeyRelayGuard.ts` — the caller must be a proven participant (membership/receipt, or the device has the line `SessionKey` `issuedByServer` from the creation of the conversation), each `deviceId` must be a real device that is **already registered** in the conversation, and other people's devices only if the owner is a proven participant (audit pass 3 N3-01) |
| `sessionUtils.ts` | `clearAuthCookies`, `revokeFamily` |
| `lib/prisma.ts` | PrismaClient + `@prisma/adapter-pg`; sslmode only for non-local hosts |
| `lib/redis.ts` | `redisClient`, `connectRedis` |
| `lib/sodium.ts` | `getSodium` singleton |

## 22.6 Jobs (`jobs/`, 5)

| Job | Schedule | Behavior |
|---|---|---|
| `messageSweeper.ts` | every minute | delete expired (>expiresAt or >14d) messages ordered by `expiresAt` asc (nulls first), 500/page, ≤20 pages per run; notify via `message:deleted_batch`; single query for affected conversations |
| `systemSweeper.ts` | daily 00:00 | purge expired refresh tokens + session keys, Dead-Man's-Switch account deletion |
| `cleanup.ts` | daily 00:00 | retention cleanup (orphan/R2 files, expired rows) |
| `ktSnapshot.ts` | daily 03:30 | upload latest verified KT snapshot to R2 (30 day retention, only when `KT_SNAPSHOT_DIR` exists) |
| `pirSnapshot.ts` | daily 04:15 + every 3 minutes | build snapshot `User.oprfIndex`, write atomic to `PIR_SNAPSHOT_PATH`, hot-swap sidecar via `/admin/rebuild` (need `PIR_ENABLED` + `PIR_ADMIN_TOKEN`); tick 3 minutes using `refreshPirSnapshotIfDirty` so it only rebuilds if `pir:snapshot:gen` > `pir:snapshot:built` |

## 22.7 Redis keys

| Key | Purpose | TTL |
|---|---|---|
| `nyx:upstream:<op>` / `nyx:downstream` | sidecar↔Node bridge | — |
| `active_device:<userId>` | single-active-device | 30d |
| `revoked_jti:<jti>` | refresh blacklist | token expiry |
| `cache:keys:bundle:<userId>` / `cache:keys:public:<userId>` | prekey cache | 1h |
| `rate_limit:socket:<event>:<userId>` | socket event limits | per event |
| `sandbox:newchat:<userId>:<date>` | sandbox chat limit | 1d |
| `linking_token:<token>` | QR linking | 5m |
| `burner:room:<roomId>` / `burner:terminated:<roomId>` | burner rooms | — |
| `nyx:presence:online:<conversationId>` | conversation-scoped readerTag leases | 45 s TTL |
| `rl:<limiter>:` | express-rate-limit | per limiter |

## 22.8 Security invariants

- Constant-time compares for `deleteSecret`, `authSecret`, webhook HMACs.
- `message:unsend` requires sender ownership or valid `deleteSecret`.
- 500-recipient cap on broadcast paths; parallelized `Promise.all`.
- Refresh replay classification (`utils/refreshReplay.ts`): dead family → 401 without alarm; direct-successor retry inside `REFRESH_REPLAY_GRACE_MS` (default 2 min) → benign continuation; genuine replay → family revocation + **device-scoped** `force_logout`.
- `RefreshToken` revoked rows are retained `REVOKED_REFRESH_TOKEN_RETENTION_MS` (7 d) so the `replacedById` chain survives for replay classification.

## 22.9 Tests & scripts

- `tests/` (node:test via `tsx`; **explicit file list in `server/package.json`**): unit test uses fake Prisma and **doesn't** need Postgres/Redis (e.g. `password`, `validate`, `jwt`, `mappers`, `sessionKeys`, `groupAccess`, `atRestSecrets`).
- **opt-in** tests that actually need real services: `NYX_HTTP_CONTRACT=1` → `tests/httpContract.test.ts` (Redis + Postgres, `fetch` + `app.listen(0)`), `NYX_R2_SMOKE=1` → `tests/r2Endpoint.test.ts`, and the live KT path (`KT_SERVER_URL`).
- `scripts/reset-test-env.ts`: wipes DB + Redis for E2E; refuses in production.
- The full list can be read from that one source (`pnpm --filter nyx-server test`) — don't copy it here.

## 22.10 Type declarations (`types/`, 3)

Ambient declarations (no runtime code):

| File | Purpose |
|---|---|
| `types/auth.d.ts` | `AuthPayload` (id, role, deviceId, jti) + `AuthJwtPayload` |
| `types/express.d.ts` | augments Express `Request` with `user`, `deviceId`, `jwtPayload`, `file` |
| `types/socket.io.d.ts` | legacy Socket.IO `Socket.user` augmentation |

> `prisma/seed.ts` is a **stale legacy stub** (references removed columns) — do not use it; `prisma db push` is the schema source of truth (see `09-database.md`).
