# 05 — Message Pipeline (send → receive, end to end)

## 5.1 Send path

```mermaid
sequenceDiagram
    participant UI as MessageInput/UI
    participant MS as message store
    participant CW as crypto.worker
    participant API as API (POST /api/messages)
    participant DB as PostgreSQL
    participant RD as Redis
    participant SC as Rust sidecar
    participant PT as Peer transport.worker

    UI->>MS: sendMessage(conversationId, data)
    MS->>MS: optimistic message (temp_<id>, status SENDING)
    MS->>CW: encryptMessage (SPQR braid v2 / group Sender-Key)
    CW-->>MS: ciphertext, mk (8 KiB padded)
    MS->>MS: store mk (sealed, key temp_<id>)
    MS->>MS: sealForDevice(push, devicePk) per recipient device [parallel]
    MS->>API: POST /api/messages (conversationFetch, idempotencyKey)
    API->>API: zod validate, conversation token, rate limit, dedupe
    API->>DB: Message.create (transaction, seq reserved)
    API-->>MS: 201 { ...message, held } (tempId echoed)
    MS->>MS: replace optimistic (temp_<id> → server id), migrate mk
    API->>RD: sendJsonToUser(recipient, CHAT_MESSAGE, message) [parallel]
    RD-->>SC: nyx:downstream
    SC-->>PT: uni-stream frame [CHAT_MESSAGE][len][payload]
    PT-->>PT: DATA_RECEIVED → message:new
```

### Notes

- **Optimistic UI:** the bubble appears at once; the HTTP 201 replaces it with the server message. A 20 s watchdog marks a pending bubble `FAILED`.
- **Crypto:** 1:1 messages use PQX3DH v2 on the first message (`x3dh` field in the payload) then the SPQR braid v2 header `{v:2,b:[frames]}`; groups use the per-sender key (`senderKeyId` from `signingKeyV2`). Plaintext is padded to 8 KiB blocks before sealing.
- **Self-decrypt key:** the message key (`mk`) is stored sealed under `temp_<id>` and moved to the server message id after the 201, so the sender can decrypt its own copy later.
- **Push payloads:** for each recipient device with a PQ public key, `sealForDevice` seals a small notification payload in parallel (`Promise.all`); the server only forwards the map to the push service.
- **Send transport is REST, not WebTransport.** The client posts to `/api/messages` through `conversationFetch` (conversation token proof + CSRF) with `idempotencyKey = <conversationId>:<tempId>`. The server replies 201 with the stored message (`held` flags a message request) and then relays it to each deliverable recipient via `sendJsonToUser(..., CHAT_MESSAGE, ...)` on Redis `nyx:downstream`.
- **Offline:** when the realtime transport is not connected and the payload is not a reaction, the encrypted message waits sealed in the local SQLite queue (`offlineQueueDb`, via `appStorage`). On `connect`, `processOfflineQueue` re-sends it through the sealed mailbox (5 s wait per item, exponential backoff with jitter, dropped and marked `FAILED` only after 24 h). Reactions are never queued.
- **Group key first:** before a group send the store calls `ensureGroupSession` (and rotates when `requiresKeyRotation` is set), then `emitGroupKeyDistribution`.
- **Chaff:** real frames go out immediately through the transport FIFO chain; chaff is a separate idle timer (~3 s ± 500 ms, 1000 B datagrams, tunable via `CHAFF_CONFIG`).

## 5.2 Receive path

```mermaid
sequenceDiagram
    participant SC as Rust sidecar
    participant TW as transport.worker
    participant TC as transportClient
    participant SL as socketListeners
    participant MS as message store
    participant MP as messagePipeline
    participant CW as crypto.worker
    participant V as Shadow Vault (IDB)

    SC-->>TW: uni-stream frame (from nyx:downstream)
    TW-->>TC: DATA_RECEIVED { opCode, payload }
    TC->>SL: emit('message:new', payload)
    SL->>SL: RawServerMessageSchema.parse
    SL->>MS: addIncomingMessage (per-conversation lock)
    MS->>MP: decryptMessageObject(rawMsg)
    MP->>CW: self-MK open OR SPQR braid / group Sender-Key decrypt
    CW-->>MP: plaintext
    MP->>MP: profileKey wrapper, story reply, file metadata, X3DH handshake
    MP->>V: Shadow Vault upsert (sealed at rest)
    MS->>MS: set(messages), conversation lastMessage, control messages
```

### Notes

- **Ordering lock:** `addIncomingMessage` chains on a per-conversation promise (`conversationQueue`, 2 min job timeout) so ratchet steps never interleave.
- **Inbound cache:** raw encrypted socket envelopes are sealed in `inboundEnvelopes` before decrypt and replayed at startup, reconnect and every 2 minutes until handled.
- **Dedup:** by message id, against both the store and Shadow Vault.
- **1:1 first message:** if the payload carries `x3dh` and no local ratchet state exists, the pipeline derives the session key as recipient (`deriveSessionKeyAsRecipient`), runs `dr_init_bob`, rotates the SPQR state (`rotateSpqrStateForNewSession`), and stores `spqrAuthKey`/`spqrDirection: 'B2A'`.
- **Retries:** `decryptMessage` is attempted up to 3 times (800 ms apart) on `pending`.

### Failure semantics

- Missing key → `waiting_for_key` (retryable; auto-healed via `reDecryptPendingMessages` / session-key request-reply).
- Own message that cannot be decrypted with its stored `mk` → kept as-is, never an error bubble.
- Non-owned message that fails: `waiting_for_key` for `waiting for key` / `Missing sender`, a locked notice for ratchet/decrypt failures, `[Message too old to decrypt]` for old states, `[Decryption Failed: Key out of sync]` otherwise; control/non-USER rows return `null`.
- Control messages (`STORY_KEY:`, `SYSTEM_KEY_REQUEST`, `PROTOCOL_RESET`, `GROUP_KEY_DISTRIBUTION`, `GROUP_KEY`) are handled by `evaluateControlMessage` and never rendered.

## 5.3 Wire formats

### Client ↔ sidecar frame

```
[ op_code: u8 ][ length: u32 big-endian ][ payload bytes ]
```

- Unidirectional streams: forwarded payloads (max 32 KiB payload; larger frames are rejected).
- Datagrams: chaff and small events.
- Bidirectional stream: AUTH first (`0x00` + JSON `{ token, identity: { fingerprint, installationId } }`), then `HANDSHAKE` (`0x0A`, sidecar replies `ACK`) and `HELLO` (`0x0B`, sidecar replies with a `HELLO` frame and never forwards it).
- The sidecar accepts one live session per user: a new AUTH replaces and closes the old connection.
- `CHAFF` (`0x00`) on uni/datagrams is dropped and never reaches Redis.

### Redis pub/sub envelope

Sidecar publishes to `nyx:upstream:<op_code>`:

```json
{ "user_id": "...", "device_id": "...", "op_code": 1, "payload": "<base64url>" }
```

Server publishes to `nyx:downstream`:

```json
{ "user_id": "...", "device_id": "...", "op_code": 1, "is_datagram": false, "payload": "<base64 of JSON>" }
```

Broadcast adds `user_ids: [...]`; the sidecar frames the payload and sends it to the matching session(s).

### TransportOpCode

| Code | Meaning |
|---|---|
| 0x00 | CHAFF (uni/datagram, dropped) / AUTH (bidi only) |
| 0x01 | CHAT_MESSAGE (server → client delivery) |
| 0x02 | KEY_SYNC (realtime events, key requests, burner) |
| 0x03 / 0x04 | WEBRTC_SIGNAL / WEBRTC_ICE |
| 0x06 | ACK (handshake reply) |
| 0x07 | KICK |
| 0x0A | HANDSHAKE |
| 0x0B | HELLO (capability negotiation, transport-local) |

⚠ The Rust sidecar hardcodes these numbers — keep `packages/shared/src/transport.ts` and `transport-sidecar/src/protocol.rs` in sync. Opcode `99` is the internal sidecar disconnect event consumed by the API, not a client opcode.

## 5.4 REST and realtime split

- **Auth/keys/upload/admin/presence** are REST (`web/src/lib/api.ts` — single client: `api`, `authFetch`; conversation-scoped routes use `conversationFetch`).
- **Messages are REST:** send = `POST /api/messages`; history = `GET /api/messages/:conversationId?limit=250` (backfill walks up to 4 pages with `before=<seq|createdAt>` cursor), older pages `limit=50&before=`; receipts, acks, view-once-opened and delete are also REST. There is no `GET /api/conversations/sync`.
- **Realtime (WebTransport or WSS fallback)** delivers `message:new`, key-sync events, WebRTC signaling, burner traffic, receipts batches and kicks. Upstream `CHAT_MESSAGE` from the client is not handled server-side anymore (`unhandled`), because sending moved to REST.
- **Reconnect:** exponential backoff 1 s → 30 s plus 0–1000 ms jitter; skipped while the tab is hidden or no access token exists.
- On reconnect, `doSyncMessages` reloads conversations with a bounded retry (3 failures, 5 s) and then drains the offline queue.

## 5.5 Ordering & dedup guarantees

- Per-conversation **incoming lock** serializes `doAddIncomingMessage` (no interleaved ratchet advances).
- Duplicate delivery (live event vs REST history) is deduped by message id.
- Messages carry a server-assigned `seq`; ordering compares `seq` first and `sentAt`/`createdAt` as tiebreak (`compareMessagesByOrder`), with optimistic bubbles sorted last.
- Transport FIFO chain preserves client send order per connection.
