# AUDIT_REPORT — NYX (read-only)

**Date:** 2026-10-31 · **Commit:** `b320c957` · **Version:** 3.0.0
**Property:** read-only. No source/config/schema changed. The only file written: `docs/audit/*`.

---

## 1. Executive Summary

Overall **NYX's security foundation is better than it claims in the toughest places** — at-rest privacy (sealed sender, per-conversation tag, token hash), per-client CSRF, atomic rate limit, and crypto format discipline (8 KB padding, envelope `ENC1:`/`ENC2:`, `deleteSecret` as hash + `timingSafeEqual`) all of which I verified in the code, not just in document. There is no **Critical** and no **High** that I can prove.

What's left is a **hole in the realtime path**: the socket/WebTransport layer has some operations that modify or delete data with `conversationId`/`messageId` from clients without proof of membership. The reasons are uniform — the REST path already has a gate (group token, admin capability, `deleteSecret`), the realtime path does not use the same gate.

### Top five risks

1. **`message:view_once_opened` deletes any message without owner check** (`realtimeHandlers.ts:815-828`). Any recipient (or anyone who knows the message id) can remove the message from the queue and fake a "viewed" receipt. **F-01**
2. **Write the SYSTEM line to any `conversationId` without authorization** (`group:fulfilled_key` / `metadata:updated`, `realtimeHandlers.ts:651-760`). Pollution of other people's history and forced crypto work on clients. **F-02**
3. **Single-active-device fail-open on Redis error** (`redisBridge.ts:155-161`). Security controls (not just anti-abuse) are silently missing, and `null` results are cached 60 seconds. Docs/03 §3.3 claims do not apply at that time. **F-04**
4. **`POST /api/messages` does not store `deleteSecret`** so REST path messages can never be unsend/deleted. The route is still mounted and documented as a fallback. **F-03**
5. **Presign upload accepts unlimited `urlTtl`/`fileRetention`** (`uploads.ts:74-90`), weakening the "URL is 5 minutes old" assumption. **F-06**

### Release feasibility opinion

**Ready to release after 4 small fixes (± half a working day), not after a refactor.**

Fixes F-01, F-02, F-04, and F-03 are each local: one authorization branch, one failed fail-open `try/catch`, one field in Zod schema + one line in `create`. Nothing touches frozen formatting (`docs/04`), padding, or primitives. The rest (F-05…F-13, U-01) could be included in the next release.

One thing a human **must** decide before release: **F-11** — whether the client accepted the login session key without verifying the sender. I can't be sure statically, and if the answer is "yes", it goes up to High (key injection) and becomes a mandatory repair.

---

## 2. Scope & Coverage

### What is reviewed (by reading the code)

| Areas | Main file |
|---|---|
| Server configuration, CSP, CORS, CSRF, mounting order | `server/src/app.ts`, `index.ts` |
| Relay realtime + handler | `server/src/network/redisBridge.ts`, `realtimeHandlers.ts` |
| Middleware auth & rate limit | `server/src/middleware/auth.ts`, `rateLimiter.ts` |
| Message routing (REST) ​​| `server/src/routes/messages.ts` |
| Conversation & group routes (initial) | `routes/conversations.ts`, `routes/groups.ts` |
| Upload / R2 presign | `routes/uploads.ts` |
| Prekey bundle v2 | `routes/keys.ts` (first 140 lines) |
| At-rest secrets | `server/src/utils/atRestSecrets.ts` |
| Skema DB | `server/prisma/schema.prisma` |
| REST Client + CSRF | `web/src/lib/api.ts` |
| Decryption pipeline | `web/src/lib/messagePipeline.ts` (window X3DH) |
| Crypto worker | `crypto.worker.ts` (op inventory + all nonce points/AEAD) |
| Client delivery/unsend | `web/src/store/message.ts`, `components/MessageItem.tsx` |
| Service worker → navigation | `web/src/App.tsx` |
| CSP nginx | `ops/nginx/nyx.conf` (grep) |

### What **wasn't** reviewed

- `crypto.worker.ts` lines 1–664 and most of the op content (only inventory + nonce point/AEAD read) — **not** a full cryptographic audit.
- `packages/keytrans-wasm-v2`, `packages/keytrans-v2`, `packages/spqr-wasm`, `vendor/signal/**` (WASM/Rust/Go vendored).
- `server/kt-query/**` (Go KT log/auditor), `server/transport-sidecar/src/*.rs` protocol contents.
- `web/src/workers/transport.worker.ts`, `ohttp.worker.ts`.
- Most of `routes/auth.ts` (1875 lines) — only token/refresh pattern is grep; **register/login/recovery/PoW/WebAuthn flow is not fully read**.
- `routes/users.ts`, `stories.ts`, `burner.ts`, `subscriptions.ts`, `admin.ts`, `engine.ts`, `linkHistory.ts`, `ktQuery.ts`, `pir.ts`, `ohttp.ts`, `callTokens.ts`.
- `web/src/store/{auth,conversation,burner}.ts`, all `components/` (except `MessageItem`), `pages/`.
- `marketing/`, `ops/prometheus/**`, `ops/alertmanager/**`, `.github/workflows/**`.
- Backup `.nyxbak`, device linking (`docs/40`), KT monitor/gossip — read as a document only.

### Executed

ZXQ PH0Q sink XSS (**0 results**).

### Which cannot be executed

E2E Playwright (needs stack), E2E WebTransport (needs sidecar + Chrome), `cargo test/clippy/audit`, `kt-query/build.sh test`, Prometheus drill/load/restore, fuzz parser, DR oracle. Both suites of units (server & web) are **finished and green**; detailed numbers & duration are in `01-baseline.md`.

---

## 3. Table of Findings (in order of severity)

| ID | Severity | Confidence | Areas | Title | Location |
|---|---|---|---|---|---|
| F-01 | **Medium** | High | Realtime authz | `message:view_once_opened` deleted message without owner/membership check | `realtimeHandlers.ts:815-828` |
| F-02 | **Medium** | High | Realtime authz | The SYSTEM line is written to any `conversationId` without authorization | `realtimeHandlers.ts:651-705, 730-760` |
| F-03 | **Medium** | High | REST message | `POST /api/messages` does not save `deleteSecret` → unsend/delete impossible | `routes/messages.ts:169-190, 284-300, 320-325` |
| F-04 | **Medium** | High | Sessions/devices | Single-active-device **fail-open** when Redis errors, results cached 60 s | `redisBridge.ts:155-161` |
| F-05 | Low–Medium | High | Realtime abuse | Fan-out `typing` to any target, without stamp & relation check | `realtimeHandlers.ts:506-520` |
| F-06 | Low | High | Uploads | `urlTtl`/`fileRetention` presign no upper limit | `routes/uploads.ts:74-90` |
| F-07 | Low | High | REST message | Pagination stops prematurely when the oldest row is `seq` 0 | `routes/messages.ts:156-158` |
| F-08 | Low | High | Upload/R2 | Authorize delete objects only the last path segment; `..`/`/` retained | `routes/messages.ts:341-353` |
| F-09 | Low | High | REST input | `GET /conversations/sync?ids=` without limit on the number of IDs & without `take` | `routes/conversations.ts:50-84` |
| F-10 | Low | High | CSP | `script-src` contains `'unsafe-inline'` + wildcard `*.cloudflare.com` | `app.ts:104-112` |
| F-11 | Low (potential **High**) | Medium — **UNVERIFIED** | Realtime/lock | `session:fulfill_response` relays the key to any `requesterId` without membership check | `realtimeHandlers.ts:600-615` |
| F-12 | Information | High | Crypto/client | Dead variables in path X3DH & worker (`ciphertext`, `getSodiumLib`, `catch(e)` are empty) | `messagePipeline.ts:350,713,715,818` |
| F-13 | Low | High | Dependensi | 3 advisory (`qs` moderate, `i18next-http-backend` 2× low) | `pnpm audit` |
| U-01 | Low | High | UX | Mutation when CSRF fails → 403 no actionable message | `api.ts:190-215` |
| D-01…D-04 | Information | Medium–High | Documentation | Document drift (REST fallback, single-device, KT v1/v2 in README) | see §6 |

**No Critical. No verified Highs.**

---

## 4. Detailed Findings

### F-01 — `message:view_once_opened` deleted message without owner check

**Bukti.** `server/src/network/realtimeHandlers.ts:815-828`:

```ts
const msg = await ctx.prisma.message.findUnique({ where: { id: messageId }, select: { conversationId: true, senderId: true } });
if (!msg || msg.conversationId !== conversationId) return;
...
await ctx.prisma.message.delete({ where: { id: messageId } }).catch(() => {});
```

**Why the existing guard doesn't help.** Both values ​​come from the client payload. `msg.conversationId !== conversationId` only proves that the sender **knows** the conversation ID — not that he or she is the sender or intended recipient. Its sibling handler, `message:unsend` (`:780-800`), already has the correct check (`openedSenderId === userId` **or** `credentialTokenMatches(deleteSecret)`), so a safe pattern already exists right above it.

**Attack scenario.** (1) B becomes the recipient of a message in G's conversation; B sends `{messageId, conversationId: G}` → message is deleted before C retrieves it. (2) B triggers false `message:viewed` to the sender. (3) If the attacker gets the message ID via leak/forward, there is no need to be a member at all — just know `conversationId` (which is included in the message payload).

**Impact.** Deletion of other party's messages in the store-and-forward window (≤14 days), falsification of receipts, loss of view-once content before reading. Not a confidentiality leak (the contents remain ciphertext), but **integrity and availability** of the message.

**Fixed (not touching frozen format).** Require one of the proofs: holder `deleteSecret` (unsend pattern), or `targetRecipient === userId` for recipients. Send `message:viewed` only if proof is met.

**Test that catches.** Unit test two users: A sends, C (not receiver) sends event → `prisma.message.delete` not called, no emit `message:viewed`.

---

### F-02 — The SYSTEM line is written to any `conversationId`

**Proof.** `realtimeHandlers.ts:651-705` (`group:fulfilled_key`) and `:730-760` (`metadata:updated`). Both receive `conversationId` from the payload and then directly `tx.message.create({ data: { conversationId, type: 'SYSTEM', content: <dari klien> } })`. There is no `evaluateMemberToken`, no epoch check, no check that `requesterId`/`targetRecipients` is a participant.

**Why the other guards don't help.** The group token gates are at `server/src/routes/groups.ts` and `utils/groupAccess.ts`, but the realtime path does not pass through them. Rate limit (60/minute) limits volume, not access rights. Client signature verification denies **installing** the key, but the SYSTEM line remains saved and relays anyway.

**Scenario.** Any authenticated user who knows one `conversationId` (id co-sent to all message recipients) inserts envelope `GROUP_KEY`/`METADATA_UPDATED` (TTL 7 days) into someone else's history and sends `conversation:updated` to an arbitrary id.

**Impact.** History & DB pollution, forced crypto work on the client (v4 envelope ~2 KB per line), surface DoS, and "key changed" moments that confuse users.

**Fix.** For groups: require valid member token + epoch in body (pattern `POST /api/groups/sync`, `evaluateMemberToken`). For 1:1: bind with token/`deleteSecret` per conversation. Do not write lines when authorization fails.

**Test.** Send `group:fulfilled_key` with `conversationId` a group that does not belong to the sender → 0 rows created.

---

### F-03 — `POST /api/messages` does not save `deleteSecret`

**Proof.** Body schematic `routes/messages.ts:169-190` does not contain `deleteSecret`; `z.object` discards the unknown key, and `tx.message.create` (`:284-300`) does not fill it. `DELETE /:id` (`:314-325`) requires `message.deleteSecret`, so it's always `403 BLIND_AUTH_REQUIRED`. Compare `realtimeHandlers.ts:296-305` which stores `hashCredentialToken(deleteSecret)`.

**Why is this still reported even though this path is not yet used by the client.** The route is mounted in `app.ts`, documented as a send fallback (`docs/05 §5.4`), and the client **isn't** using it (see C17) — so there are two problems at once: a route that is broken when enabled, and the document that says the client is using it. This small improvement also closes the drift.

**Impact.** When REST fallback is turned on (e.g. when transport issues), all messages passing through it cannot be unsend or deleted — users see "delete" fail for no apparent reason.

**Fix.** Add `deleteSecret: z.string().min(32).max(128).optional()` + `deleteSecret: deleteSecret ? await hashCredentialToken(deleteSecret) : null`, and accept `repliedToId`/`senderPseudonym` for parity with WT lines.

**Test.** POST with `deleteSecret` → DELETE with same header → 204; no header → 403.

---

### F-04 — Single-active-device fail-open when Redis crashes

**Bukti.** `redisBridge.ts:155-161`:

```ts
const active = await redisClient.get(identityKey('active_device', userId)).catch(() => null);
activeDeviceCache.set(userId, { deviceId: active ?? '', expiresAt: now + 60000 });
return !active || active === deviceId;
```

**Why this is different from fail-open rate limit.** `createCheckRateLimit` fail-open is an availability decision for anti-abuse (documented). Here's a **security** control: `docs/03 §3.3` says the kicked device must not transmit. When Redis cannot be read, the legacy device may continue; worse, `null` results are cached for 60 seconds so old devices still pass after Redis recovers.

**Scenario.** An attacker holding an old device token (e.g. a lost device) waits/triggers a Redis compromise, then sends a message from the inactive device. It can also take advantage of a 60 second window after an interruption.

**Impact.** Single-device policy violation; messages from devices that should have been revived still come through. Not a key leak, but contrary to security claims.

**Fix.** Distinguish "no active device" (`!active`) from "failed to read". On error: return `false` for data opcode, and do not write cache. (Consider the explicit option `ALLOW_DEVICE_CHECK_DEGRADED=1` if the operator prefers availability.)

**Test.** Mock `redisClient.get` throws → `isActiveDeviceAllowed` = `false`, cache contains no entries.

---

### F-05 — Unlimited `typing` fan-out & no relation checks

**Proof.** `realtimeHandlers.ts:506-520`. `targetRecipients` is taken from the payload, not truncated, and not compared to peers (`collectPresencePeers` is only used for `subscribe`). Limit 30 events/minute.

**Impact.** One client can send 30×N “typing” events to arbitrary ids; event carries `userId`, so it can show the indicator to people who don't know it (noise + slight existence leak).

**Fix & test.** Limit targets to valid peers and count cap; tests with 10,000 targets should be rejected.

---

### F-06 — `urlTtl`/`fileRetention` no upper limit

**Proof.** `routes/uploads.ts:74-90`. The raw `parseInt` is passed to `getPresignedUploadUrl`. Comments mention a default of 5 minutes, but clients can request a much longer TTL and set object retention further into the future.

**Impact.** Weakens the "upload URLs are short-lived" assumption and object lifecycle; extends the window for misuse of leaked URLs.

**Fix.** Clamp `urlTtl` to `[60, 900]`, `fileRetention` to reasonable maximum (e.g. 30 days), reject non-finite/negative values.

---

### F-07 — Pagination stopped prematurely on `seq: 0`

**Proof.** `routes/messages.ts:156-158` uses truthiness: `oldestUserMessage.seq ? String(seq) : null`. Schema states `seq` defaults to 0 for legacy rows. If the last page contains `seq: 0`, `nextCursor` = `null` even though `hasMore` is true.

**Impact.** The client stops backfilling and the old history never appears (especially old groups / pre-migration rows).

**Fix.** Replace with `typeof oldestUserMessage.seq === 'number'`.

---

### F-08 — Authorize delete object R2 only on the last segment

**Proof.** `routes/messages.ts:341-353`: sanitizer `replace(/[^a-zA-Z0-9_.\-/]/g, '')` retains `/` and `..`; ownership is checked with `filename.startsWith(\`${userId}-\`)` on `parts[parts.length-1]`, then `deleteR2File(safeR2Key)` using the **full** key.

**Why the impact is limited.** R2/S3 does not normalize `..`, and userId is a UUID, so guessing someone else's prefix is ​​impractical. However, the check does not tie all keys to the owner.

**Fix.** Full regex validation `^(avatars|attachments|groups|misc)/<userId>-[A-Za-z0-9_-]+\.[a-z0-9]{1,8}$` and reject `..`.

---

### F-09 — unlimited `GET /api/conversations/sync?ids=`

**Proof.** `routes/conversations.ts:50-84`: `ids.split(',')` without stamp, `findMany({ where: { id: { in: allIds } } })` without `take`.

**Impact.** `IN` is very large per request; along with `generalLimiter` (300/15 min) can still be a burden on the DB.

**Fix & test.** `.slice(0, 200)` + validate form id; test with 10,000 IDs.

---

### F-10 — `script-src` contains `'unsafe-inline'` and the Cloudflare wildcard

**Proof.** `app.ts:104-112`. `'unsafe-inline'` is a trade-off that is **already documented** (README; docs/03 §3.7) so I don't count it as a new finding. The wider of the requirements is `https://*.cloudflare.com` in `script-src`.

**Fix.** Replace wildcards with specific hosts; if possible, move inline script to hash/nonce. **Do** not add `'unsafe-eval'` (it was correctly removed for production).

---

### F-11 — `session:fulfill_response` relays key without membership check — **UNVERIFIED impact**

**Proof.** `realtimeHandlers.ts:600-615`: just `requesterId` + `encryptedKey` (from client), then `emitEventToUser(requesterId, 'session:new_key', { …, senderId: userId })`. There is no check that the fulfiller is participant `conversationId`.

**Why haven't I called this High.** The danger depends entirely on the client: if `storeReceivedSessionKey` only accepts keys for matching sessions (conversation + interlocutor) and the AEAD failure does not overwrite the state, this is just Low spam. If the client installs it blindly, the attacker can seal the session key he knows into the victim device's public key (public key available via prekey bundle) → **key injection, potential MITM / conversational DoS**.

**That will confirm.** Read `storeReceivedSessionKey` in `web/src/store/*` and `insertSessionKey`/`deriveSessionKeyAsInitiator`; ensure there is a `conversationId` bond + peer identity + verify that the sender is a participant, and that decryption failure does not write state.

**Fixed (if confirmed).** Verify on the server that the fulfiller is a participant, **and** verify on the client that the key comes from the expected peer for that conversation.

---

### F-12 — Dead variable in crypto path

**Proof.** `oxlint`: `messagePipeline.ts:350` (`const ciphertext = payload.ciphertext;` not used), `:713` (`getSodiumLib`), `:715` (`useAuthStore`), `:818` (`catch (e)` without body). 190 web warnings + 45 servers, 0 errors.

**Impact.** No runtime impact; its value as a signal: the `ciphertext` variable in the X3DH line is worth ensuring that it is intentionally not used (not the remainder of a refactor that eliminates its use).

---

### F-13 — Advisories dependensi

`qs` moderate via Express (patched ≥6.16.1) and two advisory low `i18next-http-backend`. CI is running `pnpm audit --prod`, so this baseline is likely to make the job red unless there is an allowlist.

---

### U-01 — Mutation when CSRF fails

`api.ts:190-215`: `getCsrfToken()` swallows error and returns `""`; mutation still sent → `403 Invalid CSRF token`. The cache is reset only when the error text contains "csrf" (it happens, so the next retry is successful), but the user sees one failure that cannot be acted upon. Consider rejecting early with a "network problem, try again" message.

---

## 5. Claim Audit (brief)

Full table: `docs/audit/02-claims.md` (23 claims). Summary:

| Status | Klaim |
|---|---|
| **VERIFIED** | C1 plaintext not to server · C2 Argon2id client + HMAC pepper · C3 no email/phone/IP/userAgent · C4 encrypted profile · C6 C19 secretstream · C20 upload only octet-stream + size locked · C23 two relay one source capability |
| **PARTIAL** | C5 PQ mandatory (client yes, server still accepts bundle v1) · C10 SPQR v2 (code exists, runtime not tested) · C11 KT verify (server only proxy — compliant; WASM not audited) · C12 single-device (fail-open, F-04) |
| **FALSE** | C17 REST `POST /api/messages` as a fallback used by the client (the client never POSTs) |
| **CANNOT VERIFY** | C22 naming "Signal Protocol SPQR" (repo description missing in tree; code content = DR hybrid + optional braid) |

**Terminology question (C22):** implemented is a hybrid **Double Ratchet with PQ forward secrecy from the KEM step**, plus optional **SPQR braid (v2)** for post-compromise security. This is **not** a full Double Ratchet Signal (no classic X3DH), and `pqdr` is just a concept name for the burner (`docs/04 §4.7`). The current README wording is accurate; calling it "Signal Protocol" without qualification would be **over-state**.

---

## 6. Verified-OK (no attention required)

1. **CSRF & mount order:** `/api/groups` before CSRF and is indeed token-only; `/api/keys`, `/api/call-tokens`, `/api/pir` (cookies) under `doubleCsrfProtection`; webhooks & engines are explicitly excluded.
2. **Secret comparison:** `credentialTokenMatches` = SHA-256 + `timingSafeEqual` with long check; `deleteSecret`, `authSecret`, `adminSecretHash` hash-only.
3. **At-rest one format:** `ENC2:<keyId>:<payload>` + AAD; lookup uses a deterministic value (key ring rotation is only safe before a row is sealed). `NYX_AT_REST_PEPPER` must be in production (throw, not silent fallback).
4. **Atomic rate limit** (Lua INCR+EXPIRE) in bridge, newchat sandbox, OTPK quota.
5. **Schema privacy:** no `ipAddress`/`userAgent`; `senderId` nullable/sealed/pseudonym; `MessageStatus.userId` per-conversation tag; `BlockedUser`/`Story`/`UserHiddenConversation` without FK to `User`.
6. **Transport & bind:** `trust proxy 2`, CORS reject no throw, helmet, body 1 MB, morgan non-production, API bind loopback, metrics loopback.
7. **Upload:** mime forced `application/octet-stream`, size locked in presign (signed), key prefixed `userId-`, condition `isVerified`.
8. **XSS:** no `dangerouslySetInnerHTML`/`innerHTML`/`insertAdjacentHTML`/`document.write` in all `web/src`.
9. **i18n:** 1091 complete keys in 4 locales (script verified).
10. **Send idempotency:** `SET NX` + message id value; the duplicate returns a successful ACK with the same message.
11. **Build, lint, test:** all packages build exit 0; 0 lint errors; **711 server tests + 1108 web tests** passed without failure.

---

## 7. Manual Test Checklist (which cannot be guaranteed to be static)

Order priority; ❑ = not yet executed.

**Security**
1. ❑ Two devices: login on B while A is active → A is kicked; **turn off Redis** → can A still send? (F-04)
2. ❑ Send view-once message, then from third account send `message:view_once_opened` with real id → does message disappear? (F-01)
3. ❑ Send `group:fulfilled_key` with `conversationId` someone else's group → does the SYSTEM line appear in the history? (F-02)
4. ❑ `storeReceivedSessionKey`: send `session:new_key` from a foreign account, make sure the conversation is not corrupted (F-11).
5. ❑ Presign with `urlTtl: 31536000` → is the URL really a year old? (F-06)
6. ❑ Restore `.nyxbak` on new device + verify incorrect phrase and 1-byte tamper rejected.
7. ❑ WebAuthn PRF in Chrome Android/iOS: unlock biometrics, then check the contents of `localStorage` (is it just ciphertext).

**Realtime**
8. ❑ Two tabs: send simultaneously, check there are no duplicates (dedupe tempId) and the sequence `seq` is correct.
9. ❑ Disconnect network in the middle of sending → reconnect → no lost/duplicate messages.
10. ❑ SPQR: two clients upgrade to v2, then turn on one client's kill switch → old v2 messages still read (`web/e2e/spqr.spec.ts`).
11. ❑ WebTransport on real network (not localhost) + cert pinning; WSS fallback when sidecar dies.

**Functional**
12. ❑ Group: add members when 3 other members send simultaneously; epoch rotation; delete member → old key cannot be read.
13. ❑ Attachment 50 MB, then delete message → object R2 is completely lost.
14. ❑ Expiry messages (short TTL) are missing on both client **and** server.
15. ❑ Search for users via PIR/OHTTP; turn off `PIR_ENABLED`/`OHTTP_ENABLED` → fallback is obvious.

**PWA/UX/A11y**
16. ❑ Install PWA, offline, send messages → flush queue when online.
17. ❑ Keyboard-only: login → register → chat; focus trap modal; Escape.
18. ❑ 320 px screen & long text `pt-BR`/`id`; touch target ≥44 px.
19. ❑ Wipe/panic confirmation: is the user forced to backup before data is lost?
20. ❑ Load: `scripts/load/run-relay-load.sh` (do not go to prod).

---

## 8. Recommended Repair Sequence

### Batch A — required before public release (≈ half a day)

| # | Repair | Depends on |
|---|---|---|
| 1 | **F-01** authorization `message:view_once_opened` (pakai pola `message:unsend`) | — |
| 2 | **F-04** fail-closed (or explicit opt-in) for `isActiveDeviceAllowed` + do not cache errors | — |
| 3 | **F-02** authorization `group:fulfilled_key` & `metadata:updated` (token/epoch) | — |
| 4 | **F-03** save `deleteSecret` in `POST /api/messages` (or delete the route + fix docs/05) | product decisions |
| 5 | **F-11** client verification `storeReceivedSessionKey`; if received blind → raise to High and fix | 1 hour investigation |

Everything is local; nothing touches frozen formats, padding, primitives, or DB schemas.

### Batch B — before/at the same time as release (fast)

6. **F-07** `typeof seq === 'number'` (one line, fix history backfill).
7. **F-06** clamp `urlTtl`/`fileRetention`.
8. **F-09** cap `ids` + validation.
9. **F-05** stamp + peer check for `typing`.
10. **F-08** full R2 regex key.
11. **F-13** bump `qs`/`i18next-http-backend` (or allowlist CI with written reasons).

### Batch C — nice to have

12. **F-10** persempit `script-src` (hash/nonce, buang wildcard).
13. **F-12** clear the dead variable in the crypto path (make sure `ciphertext` is not used).
14. **U-01** Actionable CSRF message.
15. **D-01…D-04** sync documents (REST fallback, single-device qualifier, KT v1/v2 status in README).

### Batch D — non-blocking debt

16. Test a11y auto (axe) + focus trap.
17. Shard/cache web suite (531 s for 134 files) to keep CI fast after Batch A tests added.
18. Decide whether `POST /api/messages` is retained (and fixed) or deleted so that there is no second path with a different guarantee.

---

## 9. Questions for Maintainers

1. **F-11:** did the client receive `session:new_key` from any sender? (Determine severity.)
2. **C5:** Is the server deliberately still accepting bundles without `signingKeyV2` (compatibility), or is that a leftover migration that needs to be closed?
3. **F-03/D-01:** will `POST /api/messages` be reactivated? If not, it should be deleted.
4. **D-04:** README still mentions KT v1 for verification; `AGENTS.md`/docs/38 states v1 is retired. Which is correct for public release?

---

**End report.** I stop here and don't fix anything until you select the findings you want to work on.
