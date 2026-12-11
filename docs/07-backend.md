# 07 — Backend (Express API)

## 7.1 Overview

- Express 5, ESM TypeScript with `.js` import specifiers, executed via `tsx` (dev) or compiled `dist/` (prod, `node --max-old-space-size=1024 dist/index.js`).
- Boot order (`src/index.ts`): **Redis connect (awaited, hard prerequisite)** → dynamic-import `app.ts`, `redisBridge`, sweepers → `listen(4000)`.
- DB access only through `src/lib/prisma.ts` (Prisma 7 + `@prisma/adapter-pg`). **Local DB hosts must not get `sslmode=require`** (self-signed snakeoil TLS would kill every query) — the code adds it only for non-local hosts.
- Rate limiting, CSRF, compression, helmet CSP, and CORS are configured in `app.ts`.

## 7.2 Middleware

| Middleware | File | Notes |
|---|---|---|
| `requireAuth` | `middleware/auth.ts` | Cookie/Bearer JWT, Redis JTI blacklist, ban check (Redis cache 15m, invalidated on ban/unban) |
| `requireAdmin` | `middleware/auth.ts` | Role gate |
| `generalLimiter`/`authLimiter`/`uploadLimiter`/`presenceLimiter` | `middleware/rateLimiter.ts` | RedisStore; key = `clientIpTag(req)` — **HMAC pepper** of client address (CF-Connecting-IP first, then `ipKeyGenerator`), not raw address → key Redis does not store IP (`docs/30` §30.12 WS-H). `presenceLimiter` owns `/api/presence` (long polls), which `generalLimiter` skips so the inbox poll no longer consumes the send/read budget |
| CSRF | `app.ts` | `csrf-csrf`, state keyed per `x-nyx-installation-id`. `/api/pir/query` is skipped **only** if the request does not carry a session cookie (`at`/`rt`) — OHTTP lines carry scoped tokens in the envelope, not cookies |

## 7.3 Route modules

See [12-api-reference.md](12-api-reference.md) for the complete endpoint catalog. Summary of each module:

| Module | Purpose |
|---|---|
| `auth.ts` | Register, login, refresh (family reuse detection), logout/logout-all, recover (+challenge), WebAuthn register/login, transport-ticket, PoW challenge/verify, burner guest |
| `users.ts` | Profile (me), key upload, onboarding, devices, block, search (blind-index), account deletion — profile edits broadcast `user:updated` to conversation peers |
| `conversations.ts` | Create (sandbox limit), sync, details, participants (opaque broadcasts), pin, key-rotation, leave, group purge (`DELETE /:id/group`, admin capability guard), delete || `messages.ts` | Store-and-forward send, pending fetch (14d window, 250 cap), blind delete (R2 file cleanup) |
| `keys.ts` | Prekey bundle upload/fetch (Redis-cached), OTPK lifecycle, initial session, TURN creds |
| `sessionKeys.ts` | Blind relay of session keys + ratchet distribution |
| `sessions.ts` | Session list + revoke by JTI (family revoke + Redis blacklist) |
| `stories.ts` | Encrypted story blob create/list/delete |
| `uploads.ts` | Presigned R2 uploads (standard + burner), group avatars |
| `previews.ts` | Link preview fetch / image proxy |
| `subscriptions.ts` | NOWPayments webhook (HMAC verified, constant-time) — crypto-only |
| `admin.ts` | Admin console: status, ban/unban |
| `reports.ts` | Report user/bug (details sealed in DB; Discord only reportId) |
| `system.ts` | `/status` (VPS metrics) |
| `wellKnown.ts` | RFC 9727 API catalog + OAuth/OIDC/MCP discovery docs |
| `ohttp.ts` | OHTTP relay + gateway (`/api/ohttp/config`, `/relay`, `/gateway`), only installed when `OHTTP_ENABLED=1` |
| `pir.ts` | Opaque byte proxy to two servers' PIR sidecars (`/api/pir/:server/manifest`, `/query`), manifest signature verification, only when `PIR_ENABLED=1` |
| `groups.ts` | Sync anonymous groups (token in body, no cookies/JWT), mailbox + epoch |
| `callTokens.ts` | Call relay token (userId not included in envelope) |
| `ktQuery.ts` | Proxy Key Transparency proof (protobuf base64url, no parsing) |

## 7.4 Jobs

| Job | Schedule | Behavior |
|---|---|---|
| `messageSweeper` | every minute (`noOverlap`) | Deletes expired (or >14d) messages **oldest `expiresAt` first**, page size 500, draining up to 20 pages per run (10k/min) so a burst never builds a backlog; notifies recipients via `message:deleted_batch`; fetches affected `UserHiddenConversation` rows in ONE query |
| `systemSweeper` | daily 00:00 | Expired session keys, stale devices/OTPKs, Dead-Man's-Switch account deletion |
| `ktSnapshot` | daily 03:30 | Upload verified KT snapshot to R2 (30 day retention) |
| `pirSnapshot` | daily 04:15 **and** every 3 min | Snapshot `oprfIndex` + hot-swap sidecar PIR (`/admin/rebuild`); 3 minute tick only rebuilds when the generation marker (`pir/dirty.ts`) goes up, so new users/profiles appear in minutes |

## 7.5 Redis inventory

| Key pattern | Purpose | TTL |
|---|---|---|
| `nyx:upstream:<op>` / `nyx:downstream` | pub/sub with the Rust sidecar | — |
| `active_device:<userId>` | Single-active-device enforcement | 30d |
| `revoked_jti:<jti>` | Refresh-token blacklist | until token expiry |
| `ban_status:<userId>` | Ban cache (`BANNED`/`OK`) | 15m |
| `cache:keys:bundle:<userId>` / `cache:keys:public:<userId>` | Prekey cache | 1h (invalidated on key rotation) |
| `rate_limit:socket:<event>:<userId>` | Socket event limits | per event |
| `sandbox:newchat:<userId>:<date>` | Sandbox chat creation limit | 1d |
| `linking_token:<token>` | QR device-linking | 5m |
| `burner:room:<roomId>` / `burner:terminated:<roomId>` | Burner rooms | — |
| `nyx:presence:online:<conversationId>` | conversation-scoped presence leases (readerTag, no userId) | 45 s TTL |
| `rl:<limiter>:` | express-rate-limit counters | per limiter |

All increment-based limits use the atomic Lua pattern (`RATE_LIMIT_LUA`) — never INCR-then-EXPIRE.

## 7.6 Utilities

| File | Purpose |
|---|---|
| `utils/validate.ts` | `zodValidate` middleware wrapper + `safeEqualStrings` (constant-time compare — use for every secret/token) |
| `utils/sessionUtils.ts` | `clearAuthCookies` (options identical to `setAuthCookies`), `revokeFamily` (parallel Redis blacklist) |
| `utils/mappers.ts` | Prisma → wire shape (`toRawServerMessage`, `toConversation`, `hoistKeys`) — **relay payloads must NOT duplicate `content` into a `ciphertext` field** |
| `utils/jwt.ts` | Token sign/verify helpers |
| `utils/password.ts` | Argon2id hash/verify (32MB/3 iter) |
| `utils/sanitizeForLog` (`logger.ts`) | Log scrubbing |

## 7.7 Security invariants

- Timing-safe compares for: message `deleteSecret`, group `authSecret` (`GroupState`), payment webhook HMACs.
- `message:unsend` requires sender ownership OR a valid `deleteSecret`.
- Broadcasts to recipients are parallelized (`Promise.all`), with a 500-recipient cap on both REST and socket paths.
- Refresh replay is classified (`utils/refreshReplay.ts`), not assumed hostile: **already-dead family** → plain 401 (no alarm, nothing left to protect), **direct successor within the grace window** (`REFRESH_REPLAY_GRACE_MS`, default 2 min) → benign continuation for lost/slow rotation responses, otherwise → full family revocation. `force_logout` on reuse is **device-scoped** (`deviceId` in payload + target), so revoking one session never logs out the user's other devices.
- `CSRF_SECRET` is trimmed before use; empty/whitespace falls back to `JWT_SECRET` with a warning pointing at the production `.env`.

> **Full module catalog:** see [22-backend-reference.md](22-backend-reference.md) for the complete inventory of routes, middleware, bridge, utils, jobs, and Redis keys.
