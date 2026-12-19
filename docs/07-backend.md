# 07 — Backend (Express API)

## 7.1 Overview

- Express 5, ESM TypeScript with `.js` import specifiers, executed via `tsx` (dev) or compiled `dist/` (prod, `node --max-old-space-size=1024 dist/index.js`). Default bind is `127.0.0.1:4000` (`HOST`/`PORT`).
- Boot order (`src/index.ts`): **Redis connect (awaited, hard prerequisite)** → dynamic-import `app.ts`, redisBridge, sweeper jobs, metrics endpoint → WSS gateway attach (unless `WSS_GATEWAY=relay`) → jobs → `listen()`. On SIGTERM/SIGINT it drains the WSS gateway, releases upstream liveness and closes the server (5 s fallback).
- DB access only through `src/lib/prisma.ts` (Prisma 7 + `@prisma/adapter-pg`, temporal-bucket Prisma extension). **Local DB hosts must not get `sslmode=require`** (self-signed snakeoil TLS would kill every query) — the code adds it only for non-local hosts in non-dev/test envs.
- Rate limiting, CSRF, compression (skips `/api`), helmet CSP, and CORS are configured in `app.ts`.

## 7.2 Middleware

| Middleware | File | Notes |
|---|---|---|
| `requireAuth` | `middleware/auth.ts` | Cookie/Bearer JWT; validates access or OHTTP-scoped token, token gate (JTI blacklist, banned, revoked-after, active device), OHTTP scope path check |
| `requireAdmin` | `middleware/auth.ts` | Role gate (`ADMIN`) |
| `clientVersion` | `middleware/clientVersion.ts` | Rejects too-old clients (426) |
| `generalLimiter` | `middleware/rateLimiter.ts` | 300 / 15 min; skips `/presence`, message `/ack`, `OPTIONS`, `SKIP_RATE_LIMIT=1` |
| `presenceLimiter` | `middleware/rateLimiter.ts` | 2400 / 15 min, owns `/api/presence` (long polls) |
| `authLimiter` / `uploadLimiter` / `burnerLimiter` | `middleware/rateLimiter.ts` | 20/h auth, 20/h upload, 30/h burner |
| `searchLimiter` / `searchIpLimiter` / `pirQueryLimiter` | `middleware/rateLimiter.ts` | Search endpoints: per-account and per-network buckets |
| `ktProofLimiter` / `adminCleanupLimiter` | `middleware/rateLimiter.ts` | KT proof proxy 240/min; admin cleanup 5/h |
| CSRF | `app.ts` | `csrf-csrf`, state keyed per `x-nyx-installation-id`. `/api/pir/:server/query` is skipped **only** if the request does not carry a session cookie (`at`/`rt`) — OHTTP lines carry scoped tokens in the envelope, not cookies |

All Redis limiters use `RedisStore` with key `clientRateLimitTag(req)`: OHTTP relay tag or OHTTP subject tag first, then the HMAC-peppered client IP tag (`clientIpTag` → `cfAwareClientIp`). `CF-Connecting-IP` is trusted only from a trusted proxy hop (`isTrustedProxyHop`); a Redis dump therefore never holds raw client addresses.

## 7.3 Route modules

See [12-api-reference.md](12-api-reference.md) for the complete endpoint catalog. Summary of each module:

| Module | Mount | Purpose |
|---|---|---|
| `auth.ts` | `/api/auth` | Register (+ attestation), login, refresh (family reuse detection), logout/logout-all, recover (+challenge), QR device-linking status/approve, transport-ticket, OHTTP token, PoW challenge/verify, burner guest |
| `webauthn.ts` | `/api/auth` | Passkey register/login/credentials |
| `users.ts` | `/api/users` | Profile, devices, block/unblock, contact bundle, onboarding, search (blind-index + OPRF), logout, account deletion |
| `conversations.ts` | `/api/conversations` | Metadata, create (sandbox/quota), membership-token, message-request decisions, details, participant updates, pin, key-rotation, leave, group purge (`DELETE /:id/group`, admin capability guard), delete |
| `messages.ts` | `/api/messages` | History (`limit`/`before` cursor, 250 cap), REST send, view-once-opened, blind delete (R2 cleanup), receipts, ack |
| `keys.ts` | `/api/keys` | Prekey bundle upload/fetch (Redis 1h cache, invalidated on rotation), OTPK lifecycle/quota, TURN credentials |
| `sessionKeys.ts` | `/api/session-keys` | Device key lookup and ratchet relay |
| `sessions.ts` | `/api/sessions` | List sessions and revoke by JTI |
| `stories.ts` | `/api/stories` | Encrypted story blob create/list/get/delete (rate-limited) |
| `uploads.ts` | `/api/uploads` | Presigned R2 uploads (standard + burner) |
| `backup.ts` | `/api/backup` | Presigned backup upload / download URL / delete |
| `previews.ts` | `/api/previews` | Link preview fetch and image proxy |
| `pushLinks.ts` | `/api/push` | Exchange push-link token for a conversation id |
| `burner.ts` | `/api/burner` | Burner room creation and status |
| `presence.ts` | `/api/presence` | Conversation-scoped presence long-poll, typing/away leases |
| `groups.ts` | `/api/groups` | Anonymous group sync (token in body), token refresh, Privacy Pass issue/redeem, group mailbox, epoch read/write, mailbox delete |
| `callTokens.ts` | `/api/call-tokens` | Call relay token issuance (userId not stored in envelope) |
| `ktQuery.ts` | `/api/keys/kt` | Key Transparency proxy (`search`, `distinguished`, `monitor`, `config`, `head`) |
| `admin.ts` | `/api/admin` | Admin console: system status, banned users, reports, ban/unban |
| `reports.ts` | `/api/reports` | User/bug reports (details sealed in DB; Discord webhook carries only report id/kind/time) |
| `system.ts` | `/api/system` | `/status` (Redis-cached VPS metrics) |
| `linkHistory.ts` | `/api/auth/link/history` | Encrypted history-link export/import |
| `wellKnown.ts` | root | RFC 9727 API catalog, OIDC/OAuth discovery, MCP server card, agent skills index |
| `ohttp.ts` | `/api/ohttp` | OHTTP relay + gateway (`/config`, `/relay`, `/gateway`), only when `OHTTP_ENABLED=1` |
| `pir.ts` | `/api/pir` | Opaque proxy to two PIR sidecars (`/:server/manifest`, `/:server/query`) with manifest verification, only when `PIR_ENABLED=1` and ≥2 servers |

There is also `POST /api/admin/cleanup` (guarded by `adminCleanupLimiter` + admin cleanup key) in `app.ts`, and `/api/health`/readiness helpers.

## 7.4 Jobs

| Job | Schedule | Behavior |
|---|---|---|
| `messageSweeper` | every minute (`jobLock` 600 s + `noOverlap`) | Deletes expired messages or messages older than 14 days **oldest `expiresAt` first**, batch 500, up to 20 batches per run (10k/min), notifies recipients with `message:deleted_batch` and records oldest-ciphertext-age metric |
| `systemSweeper` | daily 00:00 (`jobLock` 3600 s) | Runs `runCleanup`: expired/revoked refresh tokens (revoked kept 7 d), stale session keys (30 d), Dead-Man's-Switch account deletion, expired group mailbox items, reports, username tombstones, unverified push subscriptions (24 h), expired membership rows, expired stories + R2 objects, expired uploaded objects (max 1000/run) |
| `ktSnapshot` | daily 03:30 (`jobLock`) | Uploads the verified KT snapshot to R2 (30-day retention) |
| `pirSnapshot` | daily 04:15 (`PIR_REFRESH_CRON`) **and** every 3 min dirty tick | Snapshots `oprfIndex` and hot-swaps both PIR sidecars (`/admin/rebuild`); the dirty tick rebuilds only when the generation marker (`pir/dirty.ts`) increased |

## 7.5 Redis inventory

All user-scoped keys use `identityKey(base, userId)` / `identityTag(userId)` — an HMAC-peppered tag, never the raw userId.

| Key pattern | Purpose | TTL |
|---|---|---|
| `nyx:upstream:<op>` / `nyx:downstream` | pub/sub with the Rust sidecar and WSS gateway | — |
| `active_device:<tag>` | Single-active-device enforcement | 30 d |
| `tokens_revoked_after:<tag>` | Account-recovery watermark (tokens issued before are rejected) | — |
| `revoked_jti:<jti>` | Refresh-token blacklist | until token expiry |
| `ban_status:<tag>` | Ban cache (`BANNED`/`OK`) | 15 m |
| `cache:keys:bundle:<tag>` / `cache:keys:public:<tag>` | Prekey cache | 1 h (invalidated on rotation) |
| `nyx:presence:online:<conversationId>` / `nyx:presence:rev:*` | Conversation-scoped presence leases (tags, no userId) | ~45 s lease |
| `nyx:rest_send:<conversationId>:<senderTag>:<hash>` | REST send idempotency slot | short |
| `linking_token:<token>` / `link_pending:<id>` / `link_state:<id>` | QR device-linking | 5 m |
| `burner:room:<roomId>` / `burner:terminated:<roomId>` | Burner rooms | 7 d / 24 h |
| `rl:*` | Rate limiters, chat-rest buckets, OTPK quotas, per-event socket limits, sandbox new-chat quota | per limiter |
| `pp:*` | Privacy Pass issued/spent tokens | per token TTL |
| `job:<name>` (jobLock) | Cross-worker job lock (SET NX EX, Lua release) | per job |
| `otpkq:<tag>:<tag>` | OTPK quota gate | per quota window |

All increment-based limits use the atomic Lua pattern (`RATE_LIMIT_LUA`, `utils/redisResilience.ts` and `utils/chatRateLimit.ts`) — never INCR-then-EXPIRE.

## 7.6 Utilities

| File | Purpose |
|---|---|
| `utils/validate.ts` | `zodValidate` middleware wrapper + `safeEqualStrings` (constant-time compare — use for every secret/token) |
| `utils/sessionUtils.ts` | `authCookieOptions()` (one source for set **and** clear), `clearAuthCookies`, `revokeFamily` (parallel Redis blacklist) |
| `utils/mappers.ts` | Prisma → wire shape (`toRawServerMessage`, `toConversation`, `hoistKeys`) — **relay payloads must NOT duplicate `content` into a `ciphertext` field** |
| `utils/jwt.ts` | Token sign/verify helpers |
| `utils/password.ts` | Argon2id hash/verify (32 MB, 3 iterations, parallelism 1) |
| `utils/refreshReplay.ts` | Refresh replay classification (`benign` / `reuse` / `session_ended`) |
| `utils/logger.ts` (`sanitizeForLog`) | Log scrubbing |
| `utils/atRestSecrets.ts` | `sealAtRest`/`openAtRest`, `pepperedIdentifier`, credential-token hashing |
| `utils/metrics.ts` | Metric declarations + identity-shape guard on labels |

## 7.7 Security invariants

- Timing-safe compares for message `deleteSecret` (`credentialTokenMatches`), group admin capability (`adminCapability.ts`), upload key tokens, OHTTP internal token, admin cleanup key.
- `message:unsend` requires sender ownership OR a valid `deleteSecret`; R2 deletion checks `uploadedObject` ownership.
- Recipient broadcasts are parallelized (`Promise.all`), with a 500-recipient cap (`MAX_RECIPIENTS`; guests 2).
- Refresh replay is classified (`utils/refreshReplay.ts`), not assumed hostile: **already-ended family** → plain 401 (no alarm), **direct successor within the grace window** (`REFRESH_REPLAY_GRACE_MS`, default 2 min) → benign continuation for lost/slow rotation responses, otherwise → full family revocation. `force_logout` on reuse is **device-scoped** (`deviceId` in payload + target), so revoking one session never logs out the user's other devices.
- `CSRF_SECRET` is trimmed before use; empty/whitespace falls back to `JWT_SECRET`, with a production warning pointing at the production `.env`. In production, both missing `CSRF_SECRET` and missing `JWT_SECRET` throw when no fallback exists.
- Active-device check fails closed on Redis error and never caches the failure (`isActiveDeviceAllowedWith`).

> **Full module catalog:** see [22-backend-reference.md](22-backend-reference.md) for the complete inventory of routes, middleware, bridge, utils, jobs, and Redis keys.
