# 18 — Realtime Transport (WebTransport, Redis Bridge, Calls, Push)

NYX uses **WebTransport (HTTP/3 · QUIC)** for all real-time traffic, terminated by a Rust sidecar and bridged to the Node API over Redis pub/sub. This document explains the whole stack and the realtime features layered on top (presence, typing, calls, push).

## 18.1 Architecture

```mermaid
flowchart LR
    App[Web app<br/>transport.worker] -->|QUIC frame| SC[Rust sidecar<br/>wtransport]
    SC -->|publish nyx:upstream:op| Redis[(Redis pub/sub)]
    Redis -->|subscribe nyx:downstream| SC
    Redis -->|subscribe nyx:upstream:*| Node[Node redisBridge]
    Node -->|publish nyx:downstream| Redis
    Node --> DB[(PostgreSQL)]
```

- **Opcode frame:** `[op_code: u8][length: u32 BE][payload]`. Uni-streams carry event frames; datagrams carry small frames (chaff, ICE).
- **Chaff (traffic cover):** the client emits a 1000-byte random datagram (opcode `0x00`) every ~3 s with jitter. The sidecar drops `0x00`. Real frames are never delayed.
- **Message padding:** every user message is padded to 8192 bytes before encryption.

## 18.2 WebTransport worker (`web/src/workers/transport.worker.ts`)

- Connects with URL (+ JWT ticket), optional certificate pin (`serverCertificateHashes`), and device identity (fingerprint + installationId).
- **Auth:** writes an AUTH frame (`[0x00][len][JSON{token, identity}]`) on a bidirectional stream.
- Reads uni-streams, datagrams, and bidirectional streams, then posts `DATA_RECEIVED` frames to the main thread.
- Outbound: `SEND_STREAM`/`SEND_DATAGRAM` (FIFO serialized), `START_HANDSHAKE` (bidi + 5 s timeout).
- Emits `CONNECTED`, `DISCONNECTED`, `ERROR`, `DATA_RECEIVED`, `HANDSHAKE_COMPLETED`.

## 18.3 Rust sidecar (`server/transport-sidecar/src/main.rs`)

- Terminates WebTransport; **one user = one device** (a new session kicks the previous with `KICK` / "Logged in on another device").
- **Server-initiated `KICK` (opcode `0x07`) is forwarded as a frame *before* the connection is closed** (payload intact: `{reason?, deviceId?}`) and only then torn down with "Kicked by server". The client maps that payload to the same device-scoped `force_logout` flow the WSS gateway uses (`SESSION_REVOKED`, session revoke, device kick, hardware mismatch → `auth:banned` when the payload carries only a `reason`). Without the frame the WT path could never log a revoked device out immediately — it only saw a generic disconnect reason.
- Two auth paths: URL `?ticket=` JWT (HS256, 15 s) or the bidi AUTH frame.
- **WSS fallback auth:** `handshake.auth.token` (access token in memory) aside
  cookie `at`. Since 2026-10-25 the WSS line always sends both — cookies only
  not enough when REST and relay are on different subdomains and session cookies
  host-only (`docs/10` §10.20). `connect_error` of the gateway is now logged and
  lowers client connection state (used to be silent, client was silent at `connecting`).
- **WSS fallback process:** `server/src/realtime/relay.ts` serves only
  `/socket.io` on loopback `:4001` when `WSS_GATEWAY=relay`. It runs on `core`
  beside the API (identity + Redis/Postgres trust boundary), never on `edge`;
  nginx/cloudflared routes the public `/socket.io` path to it. See `docs/10`
  §10.10.0 and `docs/10` §10.1.
- Three parallel reader loops (bidi / uni-stream / datagram) publish frames to `nyx:upstream:<opcode>`; chaff `0x00` is dropped.
- Subscribes `nyx:downstream`, frames `[op|len|payload]` back to the target session (datagram vs stream via `is_datagram`).
- On connection close, publishes opcode `99` (disconnect) for Node cleanup.
- **Hardcoded opcodes to keep in sync** with `packages/shared/src/transport.ts`: `0x00` CHAFF, `0x07` KICK, `0x0A` HANDSHAKE, `99` disconnect.

## 18.4 Redis bridge (`server/src/network/redisBridge.ts`)

- Maps `TransportOpCode` → handlers: `CHAT_MESSAGE` (inbound-only), `KEY_SYNC` (huge event switch), `WEBRTC_SIGNAL`/`WEBRTC_ICE` (`handleWebRtcRelay` in `realtimeHandlers.ts` — shared with the WSS gateway), `ACK`, `AUTH` (single-device + hardware binding), `99` disconnect. Presence/typing have no opcode; they are token-scoped REST long polls.
- `emitEventToUser(userId, event, data)` wraps named events as a `KEY_SYNC` frame `{event, data}` for legacy compatibility — the client re-maps to the event table in `packages/shared/src/socket.ts`.
- Per-event rate limiting uses the atomic Lua `RATE_LIMIT_LUA` — **enforced inside the handlers**, not per relay, so the WT and WSS paths share one counter per `(user, bucket)`. Data buckets: `chat_message` 120/min and `message_ack_delivered` 240/min. Presence/typing use a token-keyed 30/min bucket in `routes/presence.ts`.
- The account-authenticated socket carries key sync, call signaling, device link and push subscription; it has no mailbox wake path. Sealed message delivery relies on OHTTP mailbox polling plus content-free Web Push, so the account socket does not receive recipient tags.

## 18.5 Presence & typing

- Token-scoped REST long poll: `GET /api/presence/:id` returns the member tag map, `POST /:id/poll` holds for 8 s and renews a 45 s lease, `POST /:id/typing` and `POST /:id/away` are explicit signals. No account JWT, no socket opcode.
- Events carry only `readerTag`; `presenceHub.ts` stores leases in `nyx:presence:online:<conversationId>` and fans out through Redis pub/sub, so every API replica can serve a poller. `web/src/store/presence.ts` maps tags to local userIds for `TypingIndicator`.
- OHTTP is used when enabled (`withToken:false`); the conversation token is the only credential inside the envelope.

## 18.6 Calls (WebRTC, P2P)

- Signaling (SDP/ICE) is relayed through the transport (`WEBRTC_SIGNAL`/`WEBRTC_ICE`), wrapped in E2EE (`encryptCallSignal`). Call tokens and signaling remain account-bound (account JWT / transport ticket); the server only pathfinds and media flows P2P.
- `callStore.ts` manages call state (incoming/outgoing, video/audio, streams); `CallOverlay` is the UI.
- TURN credentials come from `GET /api/keys/turn`: coturn self-host primary (`TURN_URLS` + `TURN_STATIC_AUTH_SECRET`, HMAC time-limited) → Cloudflare TURN → carrier-owned STUN (`ICE_STUN_URLS`) → 503/502. **None** third party STUN (Google STUN has been removed, `docs/45` §45.3.1).

## 18.7 Push notifications

- `usePushNotifications` subscribes via VAPID; the subscription is sent through the transport (`push:subscribe`).
- Verification (docs/44 G): `push:subscribe` stores the row unverified and sends a challenge push (`{type:'PUSH_VERIFY', data:{challenge}}`, no identity, no content). The service worker forwards it to open windows, the page answers `push:verify` on the authenticated socket, and only then is `verifiedAt` set. An unverified row never receives a message push and cleanup removes it after 24 h.
- `sendPushNotification` (server) encrypts a **per-device payload** (`pushPayloadMap[deviceId]`, ≤ 3000 bytes) — the service worker shows generic text; the app decrypts on open.
- Service worker (`web/src/sw.ts`): `notificationclick` → focus tab + `PWA_ROUTER_NAVIGATE` message; suppressed when already viewing the same chat.

## 18.8 Reconnect & offline sync

- `connection.ts` schedules exponential-backoff reconnect (base 1 s, cap 30 s, jitter), gated on `visibilityState === 'visible'` and an existing access token; `App.tsx`'s visibility handler also reconnects on focus.
- On `connect`, `socketListeners.doSyncMessages` fetches pending messages per conversation (see §15.7).

## 18.9 Files to know

| File | Role |
|---|---|
| `web/src/lib/transportClient.ts` | `NyxWebTransportClient` (EventEmitter wrapper), `connectSocket`, send helpers |
| `web/src/workers/transport.worker.ts` | WebTransport QUIC + chaff + framing |
| `web/src/lib/socketListeners.ts` | main-thread event → store mapping, offline sync |
| `web/src/lib/webrtc.ts` | call signaling, peer connections |
| `web/src/store/connection.ts` | reconnect scheduler, known device records |
| `web/src/store/presence.ts`, `callStore.ts` | presence / call state |
| `web/src/sw.ts` | service worker, push handling |
| `server/transport-sidecar/src/main.rs` | QUIC termination, session map, kick |
| `server/src/network/redisBridge.ts` | opcode handlers, presence, relay |
| `server/src/utils/sendPushNotification.ts` | VAPID push |
| `packages/shared/src/transport.ts` | `TransportOpCode` enum |
| `packages/shared/src/socket.ts` | event maps |
