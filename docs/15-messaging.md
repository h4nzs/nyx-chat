# 15 — Messaging (End-to-End Send/Receive)

How a single message travels from the sender's keystroke to the recipient's screen — and back as a read receipt. Covers the full E2EE pipeline, message statuses, and every message-level feature (reactions, edits, unsend, view-once, silent, expiry, voice).

## 15.1 The core pipeline

```mermaid
sequenceDiagram
    participant I as MessageInput
    participant MS as message store
    participant C as encryptMessage (utils/crypto)
    participant W as crypto.worker
    participant API as Node API
    participant R as Recipient client

    I->>MS: sendMessage(conversationId, {content})
    MS->>C: encryptMessage(text, conversationId, isGroup, messageId)
    C->>W: spqr_ratchet_encrypt (1:1) / group_ratchet_encrypt (group)
    W-->>C: { header/frames, ciphertext, mk }
    MS->>API: POST /api/messages (conversation token, idempotencyKey)
    API->>API: create Message (blind: Bytes ciphertext, seq, expiresAt)
    API-->>MS: 201 { message row }
    API->>R: downstream CHAT_MESSAGE via Redis → sidecar
    R->>R: messagePipeline.decryptMessageObject -> render
```

- **Encryption** lives in `web/src/utils/crypto.ts` (`encryptMessage` → `doEncryptMessage`). 1:1 uses the SPQR braid v2 (`spqr_ratchet_encrypt` in `web/src/workers/crypto.worker.ts`, wrapped by `web/src/lib/spqrSession.ts` / `spqrWire.ts`); groups use the Sender-Key ratchet v2 (`group_ratchet_encrypt`). The main thread reaches the worker via `crypto-worker-proxy.ts`.
- **Transport of the send** is the REST route `POST /api/messages` (`conversationFetch` with the conversation token, `idempotencyKey = <conversationId>:<tempId>`). Recipients get the ciphertext downstream over the relay (WebTransport or WSS). Offline devices queue the encrypted payload in the local SQLite `offlineQueue` table (§15.7).
- **Decryption** is centralized in `web/src/lib/messagePipeline.ts` (`decryptMessageObject`) — the single source of truth for text + file keys, braid/ratchet handling, and `waiting_for_key` states. Never duplicate this logic in a component.
- **Optimistic UI:** `addOptimisticMessage` writes a temp message (`temp_<ts>`, status `SENDING`), then the server row replaces it (`SENT`; `FAILED` on error). A separate client-side field `receipt` (`DELIVERED` | `READ`) tracks acknowledgement (§15.3).

## 15.2 Sending vs receiving (1:1 and group)

| Path | Encryption | Key source |
|---|---|---|
| 1:1 | SPQR braid ratchet v2 (PQX3DH / X-Wing seeded) | braid state `nyx_spqr_state_v1:<conversationId>` sealed `ENC1:` + session state (`ratchetSessions`, sealed at rest) |
| Group | Sender-Key ratchet v2 | per-(conversation, sender) sender/receiver state in `keychainDb` (`ENC1:` at rest) |

- **No DR v1 fallback:** `decryptMessage` rejects any non-v2 header (`ratchet header is not v2 (old format)`) and any session without `spqrAuthKey`/`spqrDirection` (`spqr: this session has no braid root`). The `dr_ratchet_encrypt`/`dr_ratchet_decrypt` worker ops still exist in the catalog but have no caller on the message path.
- The fan-out for groups is **client-side**: the sender distributes its sender key to every member device. `ensureGroupSession` creates the sender state; envelopes are sealed per target device and posted to the group mailbox (`web/src/lib/groupMailbox.ts` → `POST /api/groups/:id/mailbox`, `KEY_ENVELOPE` tagged `HMAC(memberToken, "nyx-mailbox-v1")`); `emitGroupKeyDistribution` → `group:fulfilled_key` stays as the pairwise fallback when the mailbox did not deliver. Requests use `group:request_key` and the mailbox `KEY_REQUEST` item.
- Own messages are decrypted back using the stored message key `mk` (`storeMessageKeySecurely`, sealed with the master seed); if that fails the normal SPQR path runs. On final failure the message is marked `waiting_for_key` — never an error bubble. After more than 3 decrypt failures the client auto-sends `PROTOCOL_RESET` and the peer rotates keys.

## 15.3 Message statuses & read receipts

- Two different fields: the **send** state `status` (`SENDING` → `SENT` / `FAILED`, local only) and the **aggregate** receipt `receipt` (`DELIVERED` → `READ`, client-side only). Since docs/44 the server stores **one encrypted receipt batch** per acknowledgement (`ReceiptBatch`) instead of one `MessageStatus` row per message and reader, and there is no `message:status_updated` event.
- **Aggregate only, never per member** (docs/44 §44.13 item 3): a batch carries `{status, readAt, ids}` and **no reader identity**. One grey double check means "at least one recipient got it", one blue double check "at least one read it" (the Signal model). A per-member list is impossible by design: every group member can open the shared group key, so a member map would show each member who else read what.
- **Arrived ≠ read.** Messages that merely arrive live (`doAddIncomingMessage`) or are backfilled on connect (`loadMessagesForConversation`) are receipted `DELIVERED` via `sendDeliveryReceipts` (`web/src/lib/deliveryReceipts.ts`). It seals the batch with the group key or a 1:1 session key (`workerXChaChaSeal`), pads it to 8 KB (`RECEIPT_PAD_BYTES`), chunks ids by 100 (`RECEIPT_CHUNK_SIZE`), groups by `(targetRecipient, sessionId)` and posts one batch per group to `POST /api/messages/:conversationId/receipts` (`{ ciphertext, targetRecipient }`) with the conversation token. `READ` comes only from `ChatWindow`/`MessageItem` when the bubble is actually visible. A sender catches up with `GET /api/messages/:conversationId/receipts` (`syncReceipts`), and live batches arrive as the `receipt:batch` event.
- **Receipt state persists locally only.** `Message.receipt` is a client-side projection stored in the Shadow Vault as a sealed structural column (`sealLocalText`); the server never returns it. On a message I sent it means "at least one recipient"; on a message I received, `READ` means **I** acknowledged it (`markMessagesReadByMe` only for batches I sealed myself), and a batch opened from another member never sets it. A write that does not carry `receipt` keeps the stored value; a malformed value is dropped without failing the row.
- **READ no longer shortens retention.** The server has no read signal, so the old 24-hour READ grace (`READ_DELETE_GRACE_MS`) is gone. Messages keep the normal 14-day store-and-forward TTL, which is also the heal window (§15.7.1): ciphertext that failed to decrypt client-side can be re-fetched once keys are repaired. Client-side, receipts are only sent for messages that **successfully decrypted** (`isUndecryptable` filter in the store; `isLiveReadSafe` for live rows).
- `ChatWindow` batches one READ receipt for the visible unread rows, and `MessageItem` queues one when its bubble becomes visible (IntersectionObserver); `queueReadReceipt` posts everything collected within 500 ms (`READ_QUEUE_DELAY_MS`) as one batch per session. Conversations flagged `isEphemeralReceipts` jitter their receipt sends (`scheduleEphemeralReceipt`). Both paths only fire for a row that is actually on screen.
- **Payloads are deleted after delivery (docs/44 §44.22).** The row and its `seq` stay; the ciphertext does not. A member declares "I persisted up to N" with the token-authenticated `POST /api/messages/:conversationId/ack` (`{ ackedSeq }`, sent by `web/src/lib/payloadAck.ts`, one request per 2 s burst). The ack is recorded only after the history sync reached the end of the server window with every message in it decrypted (`markPayloadHistoryComplete`; a failed decryption calls `markPayloadHistoryIncomplete` and holds every later ack back, so the heal window survives). Memberships whose row is past the grace window do not count as readers (`listReaderTags`). When every reader tag has an ack, the server erases `content` at or below the lowest ack (`server/src/utils/payloadAck.ts` — Lua compare-and-set for the max ack per `conv:<id>:ack` hash, then `UPDATE` batches of 500 guarded by `pg_try_advisory_xact_lock`). History filters erased rows in SQL, so pagination and `hasMore` stay correct. A Redis loss or a member who never acks leaves payloads to the 14-day sweeper: the failure mode is retention, never premature loss. `nyx_payload_deleted_total{reason}` and `nyx_payload_oldest_ciphertext_seconds` make a stuck floor visible.
- Receipt and ack writes have their own rate-limit bucket (`REST_RECEIPT_RATE_LIMIT`, scopes `receipt`/`ack`), so acknowledging never consumes the message-send budget. `GET .../receipts` returns pages ordered by the monotonic `ReceiptBatch.seq` (cursor `?after=<seq>`, `nextCursor.after`, `MAX_RECEIPTS_PAGE` per page); a cold sync starts from the oldest live page and advances forward. Only batches with `expiresAt > now` are listed (14 days from `createdAt`). The server stores the batch with the caller's `readerTag`; only the target recipient is notified live.

## 15.4 Reactions, edits, unsend

All three are **E2EE control payloads** carried inside the normal encrypted message content and interpreted by the client (not by the server):

| Feature | Payload | Notes |
|---|---|---|
| Reaction | `{ type:'reaction', targetMessageId, emoji }` / `{ type:'reaction_remove', … }` | `sendReaction` sends a normal encrypted message; `parseReaction` + `processMessagesAndReactions` in `messageParsing.ts`; rendered by `ReactionsDisplay` |
| Edit | `{ type:'edit', targetMessageId, text }` | `sendEdit` in `store/messageInput.ts`; `parseEdit`; the UI only offers Edit within **5 minutes** (`Date.now() - sentAt < 5*60*1000`), own messages, not optimistic, not a file, not `SYSTEM`, and not starting with `{`/`[` |
| Unsend | `{ type:'UNSEND', targetMessageId }` (silent) + server event `message:unsend` | server verifies sender or `deleteSecret`, deletes the row (and an owned R2 object if `r2Key` is given), then notifies recipients with `message:deleted_remotely` (handled in `socketListeners.ts`, marks the row `isDeletedLocal` like a local delete) |

System protocol payloads (`STORY_KEY`, `SYSTEM_KEY_REQUEST`, `PROTOCOL_RESET`, `GROUP_KEY_DISTRIBUTION`/`GROUP_KEY`, …) are evaluated by `evaluateControlMessage` in `messagePipeline.ts`. Reactions, edits and unsend are applied in `store/message.ts` after decryption.

## 15.5 View-once, silent, expiry

- **View-once:** the server holds no view-once state. The flag travels inside the sealed mailbox `MESSAGE` (`isViewOnce`) and is enforced by the client. Only one image or video is allowed, with no quote or caption; an invalid incoming view-once is erased and marked unavailable. The sender erases its local payload after a successful send and cannot reopen its own message. On open, the Lightbox decrypts the media, marks the local copy opened/erased, and sends a sealed `VIEW_ONCE` mailbox item to the sender; the sender's copy becomes `Opened` and its R2 object is deleted with the owner token when available. Local plaintext/blob cache/OPFS entries are removed on open. Unopened view-once messages expire after 14 days (the R2 retention window) and are shown as expired instead of staying clickable. View-once rows are excluded from search indexing and history export.
- **Silent/whisper:** the composer mute toggle marks the next send (text, file, or voice) as silent. The flag travels inside the ciphertext (`silent: true`, captured as `Message.isSilent` and kept sealed in the vault), and the sealed mailbox post carries `silent: true` so the server skips the notification push while keeping the realtime wake. Recipients still see the message, preview and unread count, but get no Dynamic Island activity and no browser push notification.
- **Expiry/auto-delete:** the timer is **per conversation** (`Conversation.expireTimer`, seconds, stored sealed in the vault) and synced with an encrypted `TIMER` control payload. Each message carries `expireTimer` (seconds) inside the ciphertext; the sender's countdown starts at send, the receiver's starts when the message is read (`startReceivedTimers`). The server never sees the timer: mailbox items use a fixed 14-day `MAILBOX_TTL_MS` (`MAX_MESSAGE_TTL_SECONDS`) and the cleanup job deletes expired rows. A client scheduler expires due messages and deletes the vault row plus local media; the vault also purges expired rows on app start and on read.
- **`expiresAt` is not the auto-delete flag.** `captureExpireTimer()` / `captureAutoDelete()` remove the ciphertext fields on decrypt (a leftover field breaks the plaintext-collapse and renders raw JSON). The flag and timer are persisted sealed in the Shadow Vault. `MessageBubble` renders the countdown only when `autoDelete` is set.
- **The vault obeys the same rule.** `ShadowVault.upsertMessages` stores `expiresAt` only for `autoDelete` rows (`expiresAtRaw = null` otherwise), and `isExpiredMessageRow` (`shadowVaultDb.ts`) treats a row as expired **only** when `autoDelete` is true and its deadline passed. The background purge and page filter use that predicate, so ordinary conversations never lose history on the server retention clock. `getMessagesForExport` (link-history archive) uses the same predicate and drops view-once rows.

#### 15.5.1 Which paths may read `expiresAt` as "this is expired"

Only a message's own timer counts. Everything else that carries a deadline
(`expiresAt` = server retention, story lifetime, presigned URL TTL) is a
**server-side** concern and must never erase local content or hide a bubble.

| Path | Rule |
|---|---|
| `shadowVaultDb.isExpiredMessageRow` (page filter, background purge, `getMessagesForExport`) | expired only when `autoDelete` and deadline passed |
| `MessageBubble` countdown / `expireMessage` | only when `autoDelete` |
| `MediaGallery`, `conversation` preview (`pickPreviewLastMessage`) | inherit the vault reader — no own expiry filter |
| R2 `fileRetention` (uploads presign) | sent only for a conversation timer and view-once; plain attachments have no delete-at |
| Story delivery | stories have their **own** 24 h lifetime; content and keys travel only as E2EE `STORY_KEY` messages (no public GET story endpoints) |
| `jobs/cleanup.ts` mailbox step (server) | deletes the **server** mailbox copy after the fixed 14-day TTL — retention, not a signal to delete the recipient's local history |

Groups follow the same rule as 1:1 here: their server TTL is 14 days, so a local message must never be blanked just because its server copy expired.

## 15.6 Voice messages

- Recorded in `MessageInput` with `MediaRecorder` (`audio/webm;codecs=opus`, 64 kbps).
- **Anonymization (DSP):** optional lowpass filter (800 Hz) + 40 Hz sine ring modulation applied in an `AudioContext` before the stream is captured (`handleStartRecording`).
- Sent as a normal encrypted file attachment (secretstream) with a `duration` field (`handleStopRecording` → upload); rendered by `VoiceMessagePlayer`.

## 15.7 Offline & reconnect

- **Offline queue** (`web/src/lib/offlineQueueDb.ts`, SQLite `offlineQueue` table via `appStorage`): an encrypted message composed while disconnected is persisted (`addToQueue`) and re-sent on reconnect (`processOfflineQueue`); reactions are not queued.
- **Pending mail:** the server keeps messages for 14 days (`GET /api/messages/:conversationId?limit=250`). On (re)connect, `socketListeners.doSyncMessages` fetches each conversation's pending messages; `loadMessagesForConversation` sorts chronologically and processes control messages (group keys, metadata) first so keys arrive before encrypted content. Failed decryptions schedule a group key request (`emitGroupKeyRequest`) and hold payload acks.
- Messages are deduplicated by id against the Shadow Vault; the vault stores the merged window.

### 15.7.1 SPQR braid session resilience (1:1)

The 1:1 ratchet is the PQ braid **SPQR v2** (docs/04 §4.5). Its state and replay
rules:

1. **Persistent braid state per conversation.** `web/src/lib/spqrState.ts` stores
   the serialized state in the KvStore under `nyx_spqr_state_v1:<conversationId>`,
   sealed `ENC1:` with `{ v: 2, s, t, a }`. Writes are debounced 250 ms
   (`SPQR_STATE_WRITE_DEBOUNCE_MS`, `saveSpqrState` → `flushSpqrState`), max 64 KiB.
   The protocol fields (`spqrAuthKey`, `spqrDirection`, `pendingHandshake`,
   `peerSessionConfirmed`) live in the sealed session state (`ratchetSessions`).
2. **Archived era states.** `rotateSpqrStateForNewSession` flushes and moves the
   current state into 3 archive slots (`…:<conversationId>#era_0..2`,
   `SPQR_STATE_ARCHIVE_SLOTS`) before a new X3DH session starts. On decrypt the
   current state is tried first; if it fails, `loadArchivedSpqrStates` is tried
   (an archived replay does **not** advance the current state). A complete miss
   fails visibly — there is no v1 fallback.
3. **Duplicate = success via stored `mk`.** Every send/decrypt stores the message
   key sealed with the master seed (`storeMessageKeySecurely` →
   `encrypt_session_key`). The pipeline tries `mk` first (including for own
   messages and `temp_` ids); an already-decrypted message decrypts from cache
   instead of colliding with the advanced braid.
4. **X3DH until confirmed.** The initiator attaches the `x3dh` handshake payload
   to every message until the first incoming reply decrypts under the current
   session (`pendingHandshake` cleared, `peerSessionConfirmed: true`). The
   recipient derives the session with `x3dh_v2_recipient` (or `_regenerate` for
   an OTPK), sets direction `B2A`, rotates the braid state and stores it. A lost
   first message is recovered from any later one. After more than 3 decrypt
   failures the client auto-sends `PROTOCOL_RESET` and re-fetches the bundle.
5. **Erase-path audit.** Soft logout only clears the auto-unlock slot — the
   at-rest keychain (ratchet sessions, braid states, skipped/archived states, MK
   cache) survives re-login; `clearAllKeys()` runs only in the nuke path.
   Deleting a conversation calls `shadowVault.deleteConversation` (which also
   deletes ratchet/group states) and `deleteSpqrState`.

## 15.8 Ghost sync & link preview

- **Ghost sync** (`fireGhostSync` in `lib/transportClient.ts`): after a group metadata reconcile (`loadConversations`), sends a silent `{ type:'GHOST_SYNC', ts }` message through the normal send path after a random delay (base 1–2 s + up to 2.5 s jitter) to reconcile membership/key state.
- **Link preview:** opt-in (`linkPreviewsEnabled`, default off). No fetch while typing: an HTTPS link shows a **Preview link** button, and the fetch runs only when pressed. The browser sends metadata and image requests through the dedicated preview OHTTP relay (`/api/ohttp/preview/relay`, config `/api/ohttp/preview/config`) to the isolated `egress` host; the core API never sees the target URL and only issues an account-free 120 s capability token (`POST /api/previews/token`). The target site sees the egress IP, not the user's IP; the egress sees the relay IP, the URL and the anonymous token, never an account ID. The gateway rejects non-HTTPS/SSRF targets, enforces 4 KiB request bodies, and caps each token at 8 requests/120 s. The image is sanitized, encrypted and uploaded as an encrypted attachment. Only `{url,title,description,siteName,image:{url,key,type,size}}` travels inside the E2EE message JSON; the remote image URL is never sent. The receiver drops previews whose HTTPS URL is no longer in the message body, and `LinkPreviewCard` decrypts the image locally.
- **Pinned messages:** end-to-end encrypted control events (`pin_message` / `unpin_message`, targeting a message id, duration 24 h / 7 d / 30 d / forever, max 3 per chat with the oldest replaced). Group pins are admin-only; DMs allow both sides, matching Signal. The server stores no pin data or routes: each client keeps the resolved pinned list in the sealed KV key `nyx_pinned_messages_v1`, replaying control events from history, pruning expired pins, and removing pins when the target message is deleted or unsent. A bar under the chat header cycles and jumps to pins; the panel lists all active pins and unpins one or all.
- **Cover traffic** (`sendCoverTraffic`): `{ type:'COVER', ts }` silent messages, rate/size gated by `coverTargetAllowed` (T4).
- **Group permission system notices:** group changes (title, description, avatar, member add/remove/leave, role, permissions) send an encrypted `group_system` silent control payload; live and history paths validate the sender against the group permissions and persist a deterministic local `isGroupNotice` message. The control type is hidden from conversation previews.

## 15.9 Files to know

| File | Role |
|---|---|
| `web/src/store/message.ts` | send/receive, optimistic updates, aggregate receipts, offline queue, reactions, edits, unsend |
| `web/src/store/messageInput.ts` | composer state, staged files, reply/edit/expiry/view-once/HD/anon/silent |
| `web/src/lib/messagePipeline.ts` | central decrypt + control-message evaluation |
| `web/src/lib/messageParsing.ts` | `parseReaction`, `parseEdit`, `parseSilent`, `processMessagesAndReactions` |
| `web/src/lib/pinnedMessages.ts`, `web/src/store/pinnedMessages.ts` | pure pin payload/expiry/limit rules and sealed local pin store |
| `web/src/hooks/usePinnedMessages.ts`, `web/src/components/PinnedMessages*.tsx`, `PinMessageDialog.tsx` | pin resolution, header bar, panel, duration dialog |
| `web/src/lib/groupPermissions.ts`, `web/src/components/GroupPermissionsCard.tsx` | encrypted group permission rules, metadata transition validation, admin controls |
| `web/src/lib/groupSystemMessages.ts` | E2EE group moderation system notices (`group_system` silent payload) |
| `web/src/utils/crypto.ts` | `encryptMessage` / `decryptMessage`, SPQR + sender-key orchestration, `mk` storage |
| `web/src/lib/spqrState.ts`, `spqrSession.ts`, `spqrWire.ts` | braid state, session steps, header framing |
| `web/src/lib/groupMailbox.ts` | group key/request envelopes in the server mailbox |
| `web/src/lib/deliveryReceipts.ts` | encrypted receipt batches (`DELIVERED`/`READ`) |
| `web/src/lib/payloadAck.ts` | payload ack queue (`POST /:id/ack`) |
| `web/src/lib/offlineQueueDb.ts` | offline send queue (SQLite `offlineQueue`) |
| `web/src/lib/conversationAuth.ts` | conversation-token headers for message routes |
| `web/src/workers/crypto.worker.ts` | `spqr_ratchet_*`, `group_ratchet_*`, `xchacha_seal`, `encrypt_session_key` |
| `server/src/network/redisBridge.ts` | relay / downstream fan-out |
| `server/src/network/realtimeHandlers.ts` | `message:unsend`, `group:request_key`, `group:fulfilled_key` |
| `server/src/routes/messages.ts` | legacy token routes (send/history/receipts/ack/view-once/delete were removed in the sealed-mailbox cutover) |
| `server/src/utils/payloadAck.ts` | ack floor + payload erase |
| `server/src/jobs/cleanup.ts` | mailbox expiry sweep (fixed 14-day TTL) |
| `web/src/lib/disappearingMessages.ts` | timer options, formatter, client expiry scheduler |
