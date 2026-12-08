# 04 — Functional Correctness & Robustness

Focus: the path I traced myself from the code. The ones I don't run are marked.

## 4.1 Send message (1:1)

The actual flow reads: `store/message.ts` → `transportClient.sendEvent('message:send')` (`:1491`) → sidecar → `nyx:upstream:1` → `handleUpstreamMessage` → `handleChatMessage`.

- **Retry idempotency** exists and is correct in form: `reserveMessageSlot` uses atomic `SET NX` + 24 hour TTL, duplicate returns ACK `ok:true` with **existing** message (`realtimeHandlers.ts:170-215`). This closes the duplicate bug when the ACK is lost.
- **Receiver limit** checked **before** insert (`:250-260`) with `maxRecipientsFor` (smaller guest) — parity with REST path.
- **TTL**: WT line calculates `ttlMs` from client `expiresAt` and defaults to 14 days; comments mentioning the old bug "messages without TTL persist forever" is closed. Consistent with the REST path.
- **Seq**: `reserveMessageSeq` + `create` in **one** transaction; failure does not write seq 0. Fine.
- **Note:** `sendPushNotification` is executed for each target, and `upsertMembership` is `catch` itself — membership failure does not fail delivery (true for UX, but means discovery can silently fail; there are logs).

## 4.2 Receive messages

- Lock per-conversation + dedup by id (docs/05 §5.5). `addIncomingMessage` accepts live and REST synchronous events.
- **Functional finding F-07** (pagination `seq: 0`) has an impact here: clients that were offline for a long time in groups containing legacy rows stopped before the history expired.
- **`waiting_for_key`** for own messages that failed to decrypt — according to the docs, not a bubble error.

## 4.3 Offline

- The document (docs/05 §5.1) states the message came in `offlineQueueDb` and was flushed at `connect`. Match codes (`message.ts:1401-1620`, `offlineQueueBusy`/`offlineQueueRerunNeeded` prevent two flushes simultaneously).
- **Drift:** docs/05 §5.4 implies there is a REST fallback when the transport dies. None: client never `POST /api/messages` (only GET/DELETE). So when the transport goes down, the message **just** waits for reconnect; there is no second HTTP path. This needs to be fixed in the docs, or the REST route needs to be wired (and fixed first — F-03).

## 4.4 Unsun / delete

- Client creates `deleteSecret` 64 hex on send (`message.ts:804`), stores it locally (`:890`) and sends (`:1205`), then uses `X-Delete-Token` on DELETE (`:578-580`) and on `message:unsend` event (`MessageItem.tsx:229`). The server stores it as a hash and verifies timing-safe. **WT path is consistent.**
- **F-03**: inconsistent REST path (does not save anything).
- **F-01**: `message:view_once_opened` does not use the same authorization scheme.

## 4.5 Groups

- Token-first: `/api/groups/sync`, refresh, leave using possession token; epoch rotation increments `groupEpoch` and replaces `authSecret` (hash). Gate order token → admin → member count is locked at `tests/groupAccess.test.ts` (AGENTS claim; I didn't rerun the test separately — server suite passed full).
- **F-02** is a parallel gap: *realtime* paths `group:fulfilled_key`/`metadata:updated` do not pass through the same token gate.
- Rate limit is per-token (`hashGroupToken(token)`), not per IP — by anonymous design. `MAX_SYNC_TOKENS` limits the number of tokens.

## 4.6 Attachment

- Presign → upload encrypted blob → key in message. Size is server locked and co-signed. `fileType` is mandatory `application/octet-stream`. `POST /presigned` requires `isVerified`.
- **F-06**: URL TTL/unrestricted retention.
- No orphan blob cleanup in the code; The README explicitly tells operators to install R2 lifecycle rules (honest documentation, not a bug).

## 4.7 Burner

- `burner:join/send/reply/destroy` has a rate limit, check `burner:terminated:*`, self-heal membership, and explicit ACK for terminated rooms. This closes the "silent send button" called comments.
- **Note:** `burner:send` receives `hostUserId` from the client and forwards it to `sendJsonToUser(hostUserId, …)` — any user can send `burner:receive` to any id (rate limit spam). I didn't raise it as a separate finding because the impact was the same as F-05 (spam event) and random room ID.

## 4.8 Dedup & other concurrency

- Transaction `reserveMessageSeq` + `create` avoids seq hole.
- Dedup cache `activeDeviceCache` can store the state of `null` (see F-04) — this is also a functional effect: after Redis recovers, incorrect answers persist ≤60 seconds.
- `applyGroupReleaseJitter` executes after the ACK, only holds the relay — does not hold the sender.

## 4.9 The path to failure that I consider to be sound

| Scenario | Observable behavior |
|---|---|
| Worker crash/timeout | `crypto-worker-proxy` has a timeout of 120s/600s/300s; refuse, not hang. |
| Vault locked while writing | `encryptValueAtRest` **throw** and caller must skip write (fail-closed, docs/04 §4.8) — column becomes absent, not plaintext. |
| Redis is down | rate limit fail-open (intentional, documented); **but** single-device also fail-open (F-04). |
| CSRF token failed to retrieve | `getCsrfToken` returns `""`; fixed mutations are sent without headers → 403 with confusing messages (UX, see 05). |
| Client is too old | 426+ full screen (`ClientVersionRequiredPage`), not toast. |

## 4.10 What I cannot confirm statically

- DRAT recovery after `PROTOCOL_RESET`, out-of-order > capacity `skippedKeys`, and desync after crash in the middle of persist state (requires two client runtime).
- Real SPQR v2/rollback behavior (needs sidecar + Chrome + two tabs).
- WebAuthn PRF on real devices, offline PWA, and device migration via `/link`.
