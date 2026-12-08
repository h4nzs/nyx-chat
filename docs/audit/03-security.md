# 03 — Security Review by Layer

Rules: each finding calls `file:line` and the code path. The ones I can't confirm are labeled **UNVERIFIED**.

## 3.1 Attack model used

(a) malicious server/DB/Redis/R2 operator or leaked DB dump, (b) malicious authenticated user, (c) accountless network attacker, (d) malicious contact/group member, (e) device stealer, (f) XSS on client.

## 3.2 Findings

### F-01 — `message:view_once_opened` deletes anyone's messages without owner/membership check — **Medium / High**

`server/src/network/realtimeHandlers.ts:815-828`

```ts
const msg = await ctx.prisma.message.findUnique({ where: { id: messageId }, select: {...} });
if (!msg || msg.conversationId !== conversationId) return;
...
await ctx.prisma.message.delete({ where: { id: messageId } }).catch(() => {});
```

`messageId` **and** `conversationId` both come from the client, so the `msg.conversationId !== conversationId` comparison only proves that the sender knows the conversation ID — not that he is the sender of the message or the intended recipient. Compare that to `message:unsend` just above it (`:780-800`) which checks for a valid `openedSenderId === userId` **or** `deleteSecret`.

**Scenario:** any recipient in a conversation (or anyone who has seen the message id, since the id is sent to all recipients) sends `{messageId, conversationId}` → the message disappears from the store-and-forward queue before another recipient picks it up, and the original sender receives a fake `message:viewed` event. **Impact:** deletion of other party's messages (≤14 day window), falsification of "already viewed" receipts, view-once content is lost before being read. **Fix:** require proof of either — `deleteSecret` (unsend pattern), or `targetRecipient === userId` for recipients, and do not send event `message:viewed` if proof is not recipient. **Test:** unit test `realtimeHandlers` that sends events with the third user and ensures `message.delete` is not called.

### F-02 — Write SYSTEM line to any `conversationId` without membership authorization — **Medium / High**

`realtimeHandlers.ts:651-705` (`group:fulfilled_key`) and `:730-760` (`metadata:updated`).

Both branches receive `conversationId` from the payload, then immediately `tx.message.create({ data: { conversationId, type: 'SYSTEM', content: <dari klien> ... } })`. There is no check that the sender is a member of the conversation (1:1 conversations do not have a list of members on the server, but the *group* is not checked against the token/epoch either — unlike the `/api/groups/*` path which uses `evaluateMemberToken`). `group:fulfilled_key` also forwards `emitPayload` to any `requesterId`.

**Scenario:** any authenticated user who knows one `conversationId` can insert a SYSTEM line (≤60/minute, 7 day TTL) into someone else's conversation history, trigger `conversation:updated` to an arbitrary id, and have the receiving client process a `GROUP_KEY` envelope that was never requested. Signature verification on the client holds *key installation*, but the row remains saved and relays. **Impact:** DB/history pollution, crypto work on the client (2 KB envelope per line), DoS surface. **Fix:** for groups, require a valid member/epoch token in the body (like `POST /api/groups/sync`); for 1:1, require `deleteSecret`/token binding to the conversation. **Test:** send `group:fulfilled_key` with group `conversationId` to which the sender does not belong → should be rejected and not write the line.

### F-03 — `POST /api/messages` never stores `deleteSecret`, so REST path messages cannot be unsend/deleted — **Medium / High**

Body schematic `server/src/routes/messages.ts:169-190` does not contain `deleteSecret`; `z.object` discards unknown keys, and `tx.message.create` in `:284-300` only fills in `conversationId, senderId: null, content, sessionId, seq, createdAt, expiresAt, isViewOnce`. The realtime path stores it as a hash (`realtimeHandlers.ts:296-305`). As a result `DELETE /:id` always falls to `:320-322` → `403 BLIND_AUTH_REQUIRED: Message cannot be deleted (no delete secret)`.

This path is currently **not used by the client** (see C17), so its impact is latent — but the route is mounted, documented as a fallback (docs/05 §5.4), and breaks immediately when used. **Fix:** add `deleteSecret: z.string().min(32).max(128).optional()` and `deleteSecret: deleteSecret ? hashCredentialToken(deleteSecret) : null`; simultaneously accept `repliedToId` and `senderPseudonym` for parity with the WT line. **Test:** POST then DELETE with the same token → 204.

### F-04 — Fail-open on single-device enforcement when Redis crashes — **Medium / High**

`server/src/network/redisBridge.ts:155-161`

```ts
const active = await redisClient.get(identityKey('active_device', userId)).catch(() => null);
activeDeviceCache.set(userId, { deviceId: active ?? '', expiresAt: now + 60000 });
return !active || active === deviceId;
```

If GET fails, `active` becomes `null` and the function returns `true` — the kicked device may continue sending during the outage (and the `null` result is **cached 60 seconds**). `docs/03 §3.3` states that enforcement runs server-side per-opcode; when Redis is down that claim doesn't apply. This is an availability trade-off (same as `createCheckRateLimit` fail-open), but different: this one is a security control, not anti-abuse. **Fix:** differentiate "no active device" from "unreadable" — on error, reject the data opcode (or at least don't cache the results). **Test:** mock Redis GET throws → `isActiveDeviceAllowed` should be `false` for non-active devices.

### F-05 — Fan-out `typing` to any `targetRecipients`, no limits and no relation checks — **Low–Medium / High**

`realtimeHandlers.ts:506-520`: `targetRecipients` is taken from the payload, is not limited in number, and is not checked against the peer list (`collectPresencePeers` is used only for `subscribe`). Limit is 30 events/minute, so one client can send 30×N “typing” frames to an arbitrary ID — and this event carries the sender's `userId`, so it can be used to display the name/indicator to people who don't know it. **Fix:** limit to valid peers (pattern `subscribe`) and stamp the target count. **Test:** payload with 10,000 targets → rejected.

### F-06 — `urlTtl` and `fileRetention` unrestricted presign — **Low / High**

`server/src/routes/uploads.ts:74-90`: `parseInt(req.body.urlTtl, 10)` passes directly to `getPresignedUploadUrl`, and `fileRetention` to `deleteAt` with no upper limit. `docs`/comments mentions "default 5 minutes" but clients can request TTLs of years, undermining the "short-lived upload URL" assumption. **Fix:** clamp `urlTtl` to `[60, 900]` and `fileRetention` to a reasonable maximum (e.g. 30 days). **Test:** `urlTtl: 31536000` → 400 or clamped.

### F-07 — Pagination stops prematurely when the oldest message on the page is `seq` 0 — **Low / High**

`server/src/routes/messages.ts:156-158`: `hasMore && oldestUserMessage && oldestUserMessage.seq ? String(seq) : null`. `seq` defaults to 0 for legacy lines (`schema.prisma`, comment `Message.seq`). If the last page retrieved contains the line `seq: 0`, `nextCursor` becomes `null` even though `hasMore` is true → the client stops and the old history is never retrieved. **Fix:** compare `typeof seq === 'number'` (or `seq !== null`), not truthiness.

### F-08 — R2 object delete authorization only checks last path segment — **Low / High**

`messages.ts:341-353`: sanitizer maintains `/` **and** `..`, then ownership is checked with `filename.startsWith(\`${userId}-\`)` in the last segment. `deleteR2File(safeR2Key)` uses full key. For R2 (S3) there is no path normalization, so traversal exploits practically do not occur, but the check does not actually tie all keys to the owner. **Fix:** validate key shape (`^(avatars|attachments|groups|misc)/<userId>-[A-Za-z0-9_-]+\.[a-z0-9]{1,8}$`), reject `..`.

### F-09 — `GET /api/conversations/sync?ids=` no quantity/size limit — **Low / High**

`server/src/routes/conversations.ts:50-84`: `ids.split(',')` without stamp, then `findMany({ where: { id: { in: allIds } } })` without `take`. One request can send tens of thousands of ids (the query string is limited by server/proxy size, but still quite large) and forces `IN` to be large. **Fix:** `.slice(0, 200)` + form id validation.

### F-10 — `script-src` still contains `'unsafe-inline'` and Cloudflare wildcard — **Low / High**

`server/src/app.ts:104-112`: `scriptSrc` contains `'unsafe-inline'`, `https://*.cloudflare.com`, `cloudflareinsights.com`. `'unsafe-inline'` is a **already documented** trade-off (README, docs/03 §3.7) so I don't count it as a new finding; wildcard `*.cloudflare.com` in `script-src` goes beyond the need and expands the surface if there are Cloudflare subdomains that others can control. **Improvement:** replace wildcards with specific hosts, and consider hash/nonce for inline scripts.

### F-11 — `session:fulfill_response` passes key material to any `requesterId` — **Low / Medium, UNVERIFIED impact**

`realtimeHandlers.ts:600-615`: just `requesterId` + `encryptedKey` (from client), then `emitEventToUser(requesterId, 'session:new_key', { ..., senderId: userId })`. There is no check that the fulfiller is a conversation participant. Whether this is dangerous depends entirely on whether the client installed a login session key without verifying the sender/conversation. **What needs to be confirmed:** read `storeReceivedSessionKey` in `web/src/store/*` and ensure that `encryptedKey` is only unsealed for matched sessions (`conversationId` + interlocutor) and that the AEAD failure does not overwrite the state. If the client accepts it blind, this goes up to **High** (key injection).

### F-12 — Dead variable in crypto path (bug signal) — **Info / High**

ZXQ PH0Q `:818` (`catch (e)` without body). There are no errors, but the variable `ciphertext` in line

### F-13 — Advisories dependensi — **Low / High**

`pnpm audit --prod`: **3** (1 moderate, 2 low). `qs` moderate (`server>express`, patched ≥6.16.1 — needs an Express/lockfile bump), `i18next-http-backend` 2× low (`web`, `marketing`, patched ≥4.0.4).

## 3.3 What I checked and **didn't** find any problems

- **CSRF & mount order:** `/api/groups` is intentionally before CSRF and is indeed token-only; `/api/keys`, `/api/call-tokens`, `/api/pir` (cookie based) are **below** `doubleCsrfProtection`; webhook NowPayments & `/api/engine` explicitly excluded (`app.ts:365-395`).
- **Secret comparison:** `credentialTokenMatches` uses `timingSafeEqual` with a long check first (`atRestSecrets.ts`), and the token is stored as SHA-256 (`hashCredentialToken`) — `Message.deleteSecret`, `Conversation.authSecret`, `adminSecretHash` are all hash-only.
- **Seal at-rest one format:** `ENC2:<keyId>:<payload>` + AAD; lookup uses one deterministic value (no `sealedLookupCandidates`/job re-seal, so key ring rotation is only safe before a row). Fail-closed if `NYX_AT_REST_PEPPER` is empty in production.
- **Atomic rate limit:** Lua INCR+EXPIRE (`redisBridge.ts`, `conversations.ts:104-112`, `keys.ts` OTPK quota) — no incr-then-expire pattern.
- **`trust proxy 2`** and `cors` are rejecting without throwing an error (not falling to 500), `helmet`, `x-powered-by` are disabled, body limit is 1 MB, morgan is only non-production (avoids sensitive queries in the log).
- **Privacy schema:** no `ipAddress`/`userAgent` in `RefreshToken`; `Message.senderId` nullable + sealed/pseudonym; `MessageStatus.userId` per-conversation tag; no FK to `User` for `BlockedUser`/`Story`/`UserHiddenConversation` (prevents dump from reconstructing graph).
- **Bind loopback** (`index.ts`: `HOST || '127.0.0.1'`) and loopback-only metrics.
- **Upload:** only `application/octet-stream`, size is locked in presign, key is prefixed `userId-`.
- **No `dangerouslySetInnerHTML` / `innerHTML =` / `insertAdjacentHTML` / `document.write`** in `web/src` (grep full: 0 results). This covers the most common XSS classes; the only navigation `event.data` is in `App.tsx:239-241` (service worker message, same-origin — low risk).
