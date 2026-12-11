# 15 — Messaging (End-to-End Send/Receive)

How a single message travels from the sender's keystroke to the recipient's screen — and back as a read receipt. Covers the full E2EE pipeline, message statuses, and every message-level feature (reactions, edits, unsend, view-once, silent, expiry, voice).

## 15.1 The core pipeline

```mermaid
sequenceDiagram
    participant I as MessageInput
    participant MS as message store
    participant P as messagePipeline
    participant W as crypto.worker
    participant T as transport.worker
    participant SC as Rust sidecar
    participant RB as Redis bridge (Node)
    participant DB as PostgreSQL
    participant R as Recipient client

    I->>MS: sendMessage(conversationId, {content})
    MS->>W: dr_ratchet_encrypt (Double Ratchet)
    W-->>MS: { header, ciphertext }
    MS->>T: sendStream(CHAT_MESSAGE, payload)
    T->>SC: [op=0x01][len][payload] (uni-stream)
    SC->>RB: publish nyx:upstream:0x01
    RB->>DB: create Message (blind: content=ciphertext, senderId=null for 1:1)
    RB-->>MS: ACK (op 0x06)
    RB->>SC: publish nyx:downstream (to each targetRecipient)
    SC->>R: [op=0x01][len][payload]
    R->>R: messagePipeline.decryptMessageObject -> render
```

- **Encryption** happens in `web/src/workers/crypto.worker.ts` (`dr_ratchet_encrypt` / `group_ratchet_encrypt`); the main thread reaches it via `crypto-worker-proxy.ts`.
- **Decryption** is centralized in `web/src/lib/messagePipeline.ts` (`decryptMessageObject`) — the single source of truth for text + file keys, ratchet handling, and `waiting_for_key` states. Never duplicate this logic in a component.
- **Optimistic UI:** `addOptimisticMessage` writes a temp message (`temp_<ts>`), then `replaceOptimisticMessage` swaps it for the server-confirmed one on ACK.

## 15.2 Sending vs receiving (1:1 and group)

| Path | Encryption | Key source |
|---|---|---|
| 1:1 | Double Ratchet (PQX3DH-seeded) | `SPQR`/`PQ_DR` session state (`ratchetSessions` in IDB, encrypted at rest) |
| Group | Sender-Key ratchet | per-(conversation, sender) sender/receiver state in `keychainDb` (`ENC1:` at rest) |

- The fan-out for groups is **client-side**: the sender distributes its sender key to every member via `messages:distribute_keys` (persisted as a SYSTEM control message for offline delivery).
- Own messages are decrypted back using the stored message key (`mk`), falling back to the DR path; on final failure the message is marked `waiting_for_key` — never an error bubble.

## 15.3 Message statuses & read receipts

- Statuses: `SENT` → `DELIVERED` → `READ`, as seen by the sender's client. Since [docs/44 A] the server stores **one encrypted receipt batch** per acknowledgement (`ReceiptBatch`) instead of one `MessageStatus` row per message and reader, and there is no `message:status_updated` event.
- **Aggregate only, never per member** ([docs/44 §44.13 item 3]): a batch carries `{status, readAt, ids}` and **no reader identity**. One grey double check means "at least one recipient got it", one blue double check "at least one read it" (the Signal model). A per-member list is impossible by design: every group member can open the shared group key, so a member map would show each member who else read what.
- **Arrived ≠ read.** Messages that merely arrive live (`doAddIncomingMessage`) or are backfilled on connect (`loadMessagesForConversation`) are receipted `DELIVERED` via `sendDeliveryReceipts` (`web/src/lib/deliveryReceipts.ts`), which seals the batch with the group key or a 1:1 session key, pads it to 8 KB, and posts one batch per `(sender, session)` to `POST /api/messages/:conversationId/receipts`. `READ` comes only from `ChatWindow`/`MessageItem` when the bubble is actually visible. An offline sender catches up with `GET /api/messages/:conversationId/receipts`.
- **Receipt state persists locally only.** `Message.receipt` (`DELIVERED` | `READ`, monotonic) is a client-side projection stored in the Shadow Vault as a sealed (`ENC1:`) structural column; the server never returns it. On a message I sent it means "at least one recipient"; on a message I received, `READ` means **I** acknowledged it, and a batch opened from another member never sets it — otherwise a member would inherit another member's read state from a batch it can open with the group key. A write that does not carry `receipt` (server copy, partial tombstone) keeps the stored value; a malformed value is dropped without failing the row.
- **READ no longer shortens retention.** Since [docs/44 A] the server has no read signal, so it cannot arm the old 24-hour READ grace (`READ_DELETE_GRACE_MS` is gone). Messages keep the normal 14-day store-and-forward TTL, which is also the heal window (§15.7.1): ciphertext that failed to decrypt client-side can be re-fetched once keys are repaired. Client-side, READ receipts are only sent for messages that **successfully decrypted** (`isLiveReadSafe` / `isUndecryptable` guards).
- `ChatWindow` batches one READ receipt for the visible unread rows, and `MessageItem` queues one when its bubble becomes visible (IntersectionObserver); `queueReadReceipt` posts everything collected within 500 ms as one batch, because one request per bubble spent the shared REST budget and the next message send got a 429. Both paths only fire for a row that is actually on screen.
- **Payloads are deleted after delivery (docs/44 §44.22).** The row and its `seq` stay; the ciphertext does not. A member declares "I persisted up to N" with the token-authenticated `POST /api/messages/:conversationId/ack` (`web/src/lib/payloadAck.ts`): one request per 2 s burst, monotonic, and never sent before the history sync reached the end of the server window with every message in it decrypted (a failed decryption holds every later ack back, so the §15.7.1 heal window survives). Memberships whose token expired do not count as readers. When every membership row has an ack, the server erases `content` at or below the floor (`server/src/utils/payloadAck.ts` — one Lua compare-and-set for the ack, then `UPDATE` batches of 500 guarded by `pg_try_advisory_xact_lock`). History filters erased rows in SQL, so pagination and `hasMore` stay correct. A Redis loss or a member who never acks leaves payloads to the 14-day sweeper: the failure mode is retention, never premature loss. `nyx_payload_deleted_total{reason}` and `nyx_payload_oldest_ciphertext_seconds` make a stuck floor visible.
- Receipt writes have their own rate-limit bucket (`REST_RECEIPT_RATE_LIMIT`), so acknowledging never consumes the message-send budget. `READ` bubbles are collected for 500 ms (`queueReadReceipt`) so a scroll posts one batch, not one request per bubble. A cold `GET .../receipts` returns the **newest** page; cursor pages then run forward by the monotonic `ReceiptBatch.seq` (not the 15-minute `createdAt` bucket, which could skip a batch).

## 15.4 Reactions, edits, unsend

All three are **E2EE tombstone control messages** carried through the normal message envelope and evaluated by `evaluateControlMessage` in `messagePipeline.ts`:

| Feature | Payload type | Notes |
|---|---|---|
| Reaction | `reaction` / `reaction_remove` | `sendReaction`; rendered by `ReactionsDisplay` |
| Edit | `edit` | limited to 5-minute window, own messages, non-file, non-system |
| Unsend | `UNSEND` | `message:unsend` → server verifies sender or `deleteSecret` → `message:deleted_remotely` to recipients (handled in `socketListeners.ts`, which marks the row `isDeletedLocal` like a local delete) |

## 15.5 View-once, silent, expiry

- **View-once:** `isViewOnce` flag on the message row; everything else is Redis. On send the server records the verified intended recipients (participant proof, minus the sender) as `conversationScopedTag(conversationId, userId)` in `viewonce:{messageId}:recipients`. On open the client sends the token-authenticated `POST /api/messages/:conversationId/view-once-opened`; the server records the opener the same way in `viewonce:{messageId}:opened` and notifies the sender with `message:viewed` (the sender's client hides its own copy). **1:1:** the message row is deleted on open, since there is only one intended reader. **Group:** the row is kept for members who have not opened it yet and is deleted when `SCARD(opened) >= SCARD(recipients)`, i.e. on the last open. `GET /api/messages/:conversationId` masks `content` as `null` + `isViewed: true` only for the calling user, via one `SISMEMBER` per view-once id. Both keys expire at message `expiresAt` + 1 h (never more than 14 days + 1 h). Degradation, not loss: a Redis failure never deletes the message, and a Redis restart loses `opened`, so a recipient can reopen a message already consumed. Postgres holds no per-message reader rows at all (docs/44 §44.7).
- **Silent:** content wrapped as `{ type:'silent', text }` — no notification on the recipient side.
- **Expiry/auto-delete:** `expiresAt` on the message; `messageSweeper` (cron, every minute) deletes expired messages and notifies recipients via `message:deleted_batch`. The client only marks an id `isDeletedLocal` when **that message is a timer** (`autoDelete` true) — the event also fires for ordinary messages whose server copy was dropped by the retention TTL / READ grace, and blanking those erased history from the UI (BUGFIX 2026-10-30).
- **`expiresAt` is not the auto-delete flag.** In 1:1 it is *always* set (14-day store-and-forward TTL, shortened to 24 h after READ), so the sender's actual choice travels inside the ciphertext as `autoDelete: true` (alongside the precise `sentAt`). `captureAutoDelete()` removes it on decrypt (a leftover field breaks the plaintext-collapse and renders raw JSON), and the flag is persisted sealed in the Shadow Vault. `MessageBubble` renders the countdown only when `autoDelete` is set.
- **The vault obeys the same rule (BUGFIX 2026-10-30).** `ShadowVault.upsertMessages` stores `expiresAt` only for `autoDelete` rows, and `isExpiredMessageRow` (`shadowVaultDb.ts`) treats a row as expired **only** when `autoDelete` is true and its deadline passed. Before this, the reader filtered *and* `bulkDelete`d on the server deadline: `getMessagesByConversation` dropped every 1:1 message >24 h after it was read (and the background purge erased the row), so ordinary conversations lost their history one day after being read. Rows written by older builds that carry a server deadline without `autoDelete` are left untouched — the read filter ignores them, so no migration is needed. `getMessagesForExport` (link-history archive) uses the same predicate.

#### 15.5.1 Which paths may read `expiresAt` as "this is expired" (audit 2026-10-30)

Only a message's own timer counts. Everything else that carries a deadline
(`expiresAt` = server retention, story lifetime, presigned URL TTL) is a
**server-side** concern and must never erase local content or hide a bubble.

| Path | Rule |
|---|---|
| `shadowVaultDb.isExpiredMessageRow` (page filter, background purge, `getMessagesForExport`) | expired only when `autoDelete` and deadline passed |
| `socketListeners` `message:deleted_batch` | blanks a local row only when that row is a timer |
| `MessageBubble` countdown / auto-remove | only when `autoDelete` |
| `MediaGallery`, `conversation` preview (`pickPreviewLastMessage`) | inherit the vault reader — no own expiry filter |
| R2 `fileRetention` (uploads presign) | sent only for timer (`expiresIn`) and view-once; plain attachments have no delete-at |
| `GET /api/stories/user/:id` | stories have their **own** 24 h lifetime (the feature itself), server-filtered; not `Message.expiresAt` |
| `messageSweeper` (server) | deletes the **server** copy (`expiresAt` or >14 d) — retention, not a signal to delete the recipient's local history |

Groups follow the same rule as 1:1 here: their server TTL is 14 days (no READ
grace), so before this rule any group message older than two weeks was blanked
locally as well.

## 15.6 Voice messages

- Recorded in `MessageInput` with `MediaRecorder` (Opus in WebM).
- **Anonymization (DSP):** optional lowpass filter + 40 Hz sine ring modulation applied in an `AudioContext` before the stream is captured (`handleStartRecording`).
- Encrypted like any file (secretstream) and delivered with a `duration` field; rendered by `VoiceMessagePlayer`.

## 15.7 Offline & reconnect

- **Offline queue** (`offlineQueueDb.ts`): messages composed while disconnected are persisted and re-sent on reconnect (`processOfflineQueue`).
- **Pending mail:** the server keeps messages for 14 days (`GET /api/messages/:conversationId?limit=250`). On (re)connect, `socketListeners.doSyncMessages` fetches each conversation's pending messages; `loadMessagesForConversation` sorts chronologically and processes control messages (group keys, metadata) first so keys arrive before encrypted content.
- Messages are deduplicated by id against the Shadow Vault.

### 15.7.1 DR session resilience — the 1:1 era invariants (2026-10, libsignal-derived)

The 1:1 Double Ratchet state follows the same discipline as the group pipeline
(§16.7.1), modelled on libsignal's `SessionRecord` /
`session_cipher_legacy.rs`. Previously `ratchetSessions` held a **single mutable
row** — a new X3DH/DH step destroyed the old state, and skipped keys were
one-shot, so out-of-order or late-arriving messages failed permanently with
`Ratchet Advanced!`:

1. **Archived session (fallback era lookup).** Before a state is overwritten,
   `storeRatchetSession` archives the old one under `` `${conversationId}#archived` ``
   (one slot — mirrors `ARCHIVED_STATES_MAX_LENGTH`, simplified). When the current
   state misses (`Ratchet Advanced` / `older than current state` / MAC failure),
   `doDecryptMessage` retries with the archive **before** declaring failure — the
   `promote_old_session` pattern. Archive misses never advance the current state.
2. **Skipped keys persist (MK-persist).** `deleteSkippedKey` is now a no-op; keys
   accumulate in `skippedKeys` with an LRU cap of 200/conversation in
   `storeSkippedKey` (mirrors `state.set_message_keys`). Repeated reloads can
   still decrypt messages whose message keys the ratchet already passed.
3. **Duplicate = success.** The per-`messageId` MK cache is checked at the top of
   the DR path; an already-decrypted message decrypts from cache instead of
   colliding with the advanced ratchet (controlled `DuplicatedMessage` semantics).
4. **Erase-path audit.** Soft logout only clears the auto-unlock slot — the
   at-rest keychain (ratchet sessions, skipped keys, MK cache) survives relogin;
   `clearAllKeys()` runs only in the nuke path. `deleteConversationKeychain`
   also removes the archive.

Not adopted deliberately: Signal's `MAX_FORWARD_JUMPS=25_000` (too loose for NYX's
threat model — `MAX_SKIP=1000` stands) and the manual identity-key approval
prompt (NYX warns automatically, consistent with its opaque/blind-index posture).

## 15.8 Ghost sync & link preview

- **Ghost sync** (`fireGhostSync`): sends a `GHOST_SYNC` system message to a group to reconcile membership/key state after a metadata change.
- **Link preview:** no fetch while typing (`docs/43 §43.16.2 T1`); `POST /api/previews` (SSRF-safe `secureLinkPreview.ts`) is opt-in, and the image proxy takes the URL in a POST body with `Cache-Control: private, no-store`. Rendered by `LinkPreviewCard` from `message.linkPreview`.

## 15.9 Files to know

| File | Role |
|---|---|
| `web/src/store/message.ts` | send/receive, optimistic updates, aggregate receipts, offline queue, reactions |
| `web/src/store/messageInput.ts` | composer state, staged files, reply/edit/expiry/view-once/HD/anon |
| `web/src/lib/messagePipeline.ts` | central decrypt + control-message evaluation |
| `web/src/lib/offlineQueueDb.ts` | offline send queue |
| `web/src/workers/crypto.worker.ts` | ratchet encrypt/decrypt, secretbox |
| `server/src/network/redisBridge.ts` | `handleChatMessage`, status updates, unsend, view-once |
| `server/src/routes/messages.ts` | pending fetch, blind send, blind delete |
| `server/src/jobs/messageSweeper.ts` | expiry sweep |
