# 03 — Security Model

## 3.1 Threat model

NYX is built on the **"Trust No One" (TNO)** principle. The server is treated as a fully compromised, honest-but-curious observer (and sometimes actively malicious):

| Asset | Attacker can see | Attacker cannot |
|---|---|---|
| Message content | Nothing (XChaCha20-Poly1305 ciphertext, 8KB traffic-cover padded) | Decrypt without end-device keys |
| Identities | Only `usernameHash` (client-side Argon2id blind index) | Reverse the hash |
| Social graph | Conversation IDs, participant *IDs* supplied explicitly by clients (Opaque Mailbox) | Names, avatars, profiles |
| Metadata | Timestamps, sizes, connection times | Who is chatting (beyond explicit routing hints) |

Non-goals (documented decisions): the server does not hide *message timing* against a network observer at scale — chaffing provides idle-period traffic cover, and real messages are sent immediately (see 05-message-pipeline.md).

## 3.2 Layer map

```mermaid
flowchart LR
    subgraph End device
        A[Argon2id KEK 128MB] --> B[Encrypted private keys<br/>ENCRYPT_DATA format]
        B --> C[PQX3DH handshake]
        C --> D[SPQR braid v2 / Burner PQ-DR / Sender-Key]
        D --> E[XChaCha20-Poly1305 envelope<br/>b64url nonce24||ct]
        E --> F[Traffic-cover padding 8KB]
    end
    F --> G[WebTransport QUIC / REST]
    G --> H[Blind relay: Redis + Prisma]
    H --> G
```

| Layer | Mechanism | Key file |
|---|---|---|
| Key storage at rest | `ENC1:` masterSeed-encrypted envelope (ratchet states, chain keys, skipped keys, story keys) | `web/src/lib/keychainDb.ts`, `shadowVaultDb.ts` |
| Message vault (structural fields) | `ENC1:` masterSeed-encrypted envelope (`sealLocal*`); XChaCha20-Poly1305 under a **different key path** — not the canonical `xchacha_seal` envelope | `web/src/lib/shadowVaultDb.ts`, `localAtRest.ts`, `keychainDb.ts` |
| Profile | `encryptProfile` worker op (same canonical envelope) | `crypto.worker.ts` |
| Attachments | libsodium secretstream (header + chunks), key inside the E2EE message | `crypto.worker.ts` |
| Push payloads | `pq_box_seal_v2` (X-Wing, magic `NYS2`) per recipient device via `sealForDevice`; a device without a PQ key gets **no** payload | `web/src/store/message.ts`, `web/src/lib/pqBoxSeal.ts` |

## 3.3 Authentication & sessions

- **Registration/login:** Argon2id password hash (server), username blind-indexed with Argon2id **client-side** before leaving the device.
- **Tokens:** short-lived JWT access (15m) + rotating refresh (30d) in `HttpOnly` cookies. Refresh rotation keeps family replay-detection, but replay is classified before acting (`utils/refreshReplay.ts`): a family with no live token left is a plain 401, a direct-successor retry inside `REFRESH_REPLAY_GRACE_MS` (default 2 min) continues the chain, and only otherwise is the whole family revoked (JTIs blacklisted in Redis) with a **device-scoped** `force_logout`.
- **CSRF:** double-submit cookie, server state keyed **per client** via the `x-nyx-installation-id` header. The client MUST send it consistently (same value as `getPersistentInstallationId()`) or mutations fail with 403.
- **Single active device:** enforced server-side per-opcode (`redisBridge.isActiveDeviceAllowed`, 60s cache) and at sidecar AUTH. There is **no** temporary two-device window: the `is_migrating` bypass was removed on 2026-10-29 together with the QR vault transfer. A new device gets its history from a `.nyxbak` backup or, after `/link`, from the one-time archive in `docs/40` — never from a live second session. **Fail-closed (2026-10-31):** if the Redis read of `active_device` fails, data opcodes are rejected and the failure is **not** cached (the old behaviour treated an error as "no active device" and cached that verdict for 60 s); only a successfully read "no active device" value is allowed through.

## 3.4 Hardware binding

Every device row stores `fingerprint` (SHA-256 of browser signals, stored as `HMAC(pepper, value)`) and `installationTag` (`HMAC(pepper, "install:" + installationId)`; the raw installation id stays in the client's IndexedDB key vault). On login:

- Key-carrying login (device has local keys) → the device is matched by explicit `deviceId` or `pqPublicKey`. If the binding does not match (`isDeviceBindingProven` checks the installation anchor first, then the fingerprint), the login answers `403 IDENTITY_RECOVERY_REQUIRED`; if no device matches and the account already has devices, it also answers `IDENTITY_RECOVERY_REQUIRED` (a password alone cannot add or replace keys).
- Key-less login (fresh browser) → requires an explicit `deviceId`; the same anchor/fingerprint check applies, otherwise the login is forced into the recovery flow.

## 3.5 Rate limiting & anti-abuse

- Global, auth, upload, burner, presence, search, PIR-query, KT-proof, and admin-cleanup limiters via `express-rate-limit` + `RedisStore` (`server/src/middleware/rateLimiter.ts`). The client key comes from `clientRateLimitTag()` (`server/src/utils/clientIp.ts`): OHTTP relay tag / OHTTP subject first, then `HMAC(pepper, IP)`. `cfAwareClientIp()` uses **`CF-Connecting-IP` only from a trusted proxy hop** (`isTrustedProxyHop`, default loopback, configurable via `NYX_TRUSTED_PROXIES`); `req.ip` is the fallback. Full rationale, verification, and topology requirements: `docs/10` §10.10 Step 6 — do not swap the sequence without reading that section (the `X-Forwarded-For` in front can be faked).
- Socket-level events use an **atomic Lua INCR+EXPIRE** (`RATE_LIMIT_LUA` in `server/src/utils/redisResilience.ts`) — never a separate INCR then EXPIRE (race = permanent limit).
- Sandbox for unverified users: 3 new chats/day (same atomic pattern).
- PoW: client-side Argon2id puzzle (`/api/auth/pow/*`; `minePoW` in `crypto.worker.ts`, verified server-side with the same argon2id parameters), Turnstile for registration (with 5s timeout on verify).

## 3.6 Panic & wipe

- **Panic password:** a second Argon2id hash (`NYX_PANIC_VERIFY_V1`) stored in the IndexedDB key vault; entering it on the login screen triggers `executeLocalWipe()` — which first calls `POST /api/auth/logout-all` (HttpOnly cookies cannot be cleared client-side), then wipes local/session storage, IndexedDB, the key vault, OPFS, blob cache, SPQR/KT state, and service workers.
- **Emergency eject / account deletion:** same wipe path; server-side revocation happens before local wipe (`DELETE /api/users/me` for account deletion).

## 3.7 Deliberate trade-offs (do not "fix" without a decision)

| Item | Trade-off |
|---|---|
| Biometric unlock stores the recovery phrase in localStorage under a WebAuthn-PRF-derived key | Convenience vs blast radius — accepted by maintainer |
| `'wasm-unsafe-eval'` remains in `script-src`; `'unsafe-inline'` remains only in `style-src` | Required for libsodium WASM and the inline loader `<style>` block. `'unsafe-inline'` was **removed from `script-src`** on 2026-11-01 (audit F-10 residual): the built `index.html` has zero inline `<script>` and the PWA registers through the external `registerSW.js`. `'unsafe-eval'` stays removed. |
| Read routes require **conversation-token proof**, not just a UUID | `GET /api/messages/:conversationId`, `GET /api/conversations/:id/metadata`, receipts, view-once and presence routes require a conversation-token proof (`server/src/utils/conversationAuth.ts`). There is no `/api/conversations/sync?ids=` route; the server never resolves the account on those routes. Proof is token possession, not "this message was addressed to you" (§3.7.1 D2) |
| Mailbox `tag` is visible to the server | Needed so a fulfiller can find its own envelope; server can match a presented token to an item, but not to an account (§3.7.1 D3) |
| Sidecar caches JWT/device checks at session start | Per-message device validation happens in Node (redisBridge) instead |

### 3.7.1 Explicit limits of the Opaque Mailbox (D2, D3)

These are the two places where "the server cannot see the social graph" is
deliberately weaker than the headline claim. They are **accepted trade-offs,
not bugs** — treat any change here as a protocol decision, not a refactor.

**D2 — reading a conversation requires the conversation token, not only its UUID.**
`GET /api/messages/:conversationId`, `GET /api/conversations/:id/metadata`,
receipts, view-once and presence routes require a conversation-token proof
(`server/src/utils/conversationAuth.ts`, `docs/44` §44.16): headers
`x-nyx-conversation-token`, `x-nyx-token-epoch`, `x-nyx-token-time` and
`x-nyx-token-proof`, where the proof is
`HMAC-SHA256(token, METHOD\npath\nsha256(body)\ntime)` inside a 60 s window.
The server looks up `UserHiddenConversation.tokenHash = sha256(token)`, checks
that the path's conversation id matches the row, checks `tokenEpoch` and
`expiresAt`, and never resolves `userId` on those routes. `GET
/api/conversations/sync?ids=` is gone (`docs/44` §44.16.4): conversation lists are
client state, discovery is `POST /api/groups/sync` (anonymous, token in body),
and metadata is read with the conversation token.

What this does **not** claim:

- token possession is a bearer capability for one conversation (send/read); it is
  not proof that a specific message was addressed to that user (per-recipient
  targeting is still client-declared);
- an invite-created membership row is a delivery address, not membership proof.
  `verifiedByTarget` is raised only when the target proves the row with its own
  account session (`POST /:id/membership-token`) or is the creator; delivery and
  roster filters count verified rows only (`docs/44` §44.16.9). A
  token-authenticated request never flips the flag. The row is sufficient only
  to route group key material for onboarding (`group:request_key` by the
  invitee, `group:fulfilled_key` to the invitee); a fulfiller must already be a
  verified participant, and an admin capability token does not bypass the
  requester membership check (`server/tests/realtimeAuthorization.test.ts`,
  `server/tests/realtimeHandlers.test.ts`);
- content remains unreadable without end-device keys, and 8 KB padding hides
  message length. The gate removes the existence/volume oracle, not the need
  for E2EE.

**D3 — a mailbox `tag` links one item to one token, not to a person.**
`GroupMailboxItem.tag = base64url(HMAC-SHA256(memberToken, "nyx-mailbox-v1"))`
(computed client-side in `web/src/lib/groupMailbox.ts`; the server only stores
it and checks the 43-char base64url format in `server/src/utils/groupMailbox.ts`).
When a client pulls, the server can compute that HMAC from the presented token
and see which items are addressed to it — for that pull. It cannot reverse a tag
into a user (raw member tokens are never stored; only their SHA-256 sits in
`UserHiddenConversation.tokenHash`), and it cannot build a
requester→fulfiller graph because mailbox rows carry no sender column. Residual:
one token used repeatedly lets the server group the items that single token
read; there is no account link, and post/pull run `anonymous: true` (no cookie,
CSRF, or installation ID). Details: `docs/37` §37.3.2.

## 3.8 Crypto code rules (invariants)

1. Do **not** split `crypto.worker.ts`, `crypto-worker-proxy.ts`, or related crypto files — fix in place.
2. Do not change **properties**: hybrid/PQ primitives, 8 KB padding, and one envelope shape
   (`04-crypto-protocol.md`). Old format without active writer **removed** (`38-legacy-retirement.md`),
   not maintained with a second reader line; the delete phase is at `45-open-gap-closure-plan.md`.
3. Keep key material out of React state, localStorage (except documented biometric vault), and logs — `sanitizeErrorLog` scrubs base64/JSON before logging.
