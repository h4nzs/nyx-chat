# 08 — WebTransport Sidecar (Rust)

## 8.1 Overview

`server/transport-sidecar/` — a Rust binary built on `wtransport` that terminates WebTransport (HTTP/3) sessions and bridges them to Node via Redis pub/sub. The Express API does **not** expose WebTransport; the sidecar binds its own UDP port (`0.0.0.0:TRANSPORT_PORT`, default 33333).

Code layout: `src/protocol.rs` (pure framing/HELLO rules), `src/sessions.rs` (session registry), `src/fuzz.rs` (deterministic campaign), `src/metrics.rs` (Prometheus exporter), `src/main.rs` (I/O only), `src/bin/fuzz-framing.rs` (fuzz runner), `src/lib.rs` (module exports).

## 8.2 Build & run

```bash
cd server/transport-sidecar
cargo build --release

JWT_SECRET=<server JWT secret> \
REDIS_URL=redis://127.0.0.1:6379 \
TRANSPORT_PORT=33333 \
./target/release/transport-sidecar
```

Env:

| Var | Purpose |
|---|---|
| `JWT_SECRET` | Required; verifies stream/ticket JWTs (HS256, `exp` required) |
| `REDIS_URL` | Default `redis://localhost:6379` |
| `TRANSPORT_PORT` | UDP port, default 33333 |
| `PROD_CERT_PATH` / `PROD_KEY_PATH` | CA-signed PEM cert in prod; self-signed generated otherwise |
| `NYX_AT_REST_PEPPER` | Required when `NODE_ENV=production` (so `tokens_revoked_after:` tags match the API); dev fallback is `dev-pepper:<JWT_SECRET>` |
| `TRANSPORT_METRICS_ADDR` | Exporter address, default `127.0.0.1:9465`; `0`/empty disables; non-loopback is rejected |

## 8.3 Session lifecycle

1. Auth has two accepted methods:
   - **URL ticket:** connection URL query `?ticket=<transport ticket>` (obtained from `GET /api/auth/transport-ticket`); the sidecar validates it at accept time with `typ` `transport-ticket`.
   - **Bidi AUTH:** the first bidirectional stream carries `[0x00][len u32 BE][JSON { token, identity }]` with `token` = access token (`typ: access`).
2. Both paths validate JWT signature/exp with HS256, check the token type, derive `userId`/`deviceId`, then check revocation: `revoked_jti:<jti>` and the account-recovery watermark `tokens_revoked_after:<HMAC(userId)>` (same tag function as `server/src/utils/redisIdentity.ts`). Redis errors are fail-open, like the Node gate.
3. The sidecar does **not** verify device fingerprint/installation in the AUTH `identity` field. Hardware binding is checked on the Node side (`redisBridge.ts` Layer-2 on opcode `0x00`, against the stored device row). The Node relay also does not re-verify the token: by the time a frame reaches `nyx:upstream:*`, `user_id`/`device_id` are already verified.
4. Sessions live in `src/sessions.rs` (`SessionTable`, a `DashMap` keyed `userId:deviceId:uuid`). **One active session per user:** `replace_user` removes the previous session under a per-user lock and the caller closes the old connection, so two simultaneous AUTHs cannot both survive. A concurrent test (16 AUTH × 50 rounds) guards this.
5. Per-message device revalidation against Redis `active_device:` happens on the **Node side** (`redisBridge.isActiveDeviceAllowed`).

## 8.4 Frame protocol

```
[ op_code: u8 ][ length: u32 big-endian ][ payload ]
```

- **Uni-streams** (client→server): forwarded frames (same 32 KiB payload cap; larger frames are cut).
- **Datagrams**: small frames; bounded by the QUIC path, no extra payload cap.
- **Bidi streams**: AUTH (first stream), `HANDSHAKE` (`0x0A`, sidecar replies `ACK 0x06` on the same stream), `HELLO` (`0x0B`, sidecar replies with a `HELLO` frame carrying negotiated capabilities; never forwarded). Other bidi frames with the cap are forwarded like uni frames.
- **Server→client**: the sidecar reads `nyx:downstream` and writes frames to the target session's uni-stream or datagram (`is_datagram`). `KICK` (`0x07`) goes out on a uni-stream before closing the connection.

`src/protocol.rs` holds the pure decision logic (`classify_inbound`, `parse_inbound_frame`, `parse_transport_hello`, `hello_reply_frame`, `kick_frame`, `downstream_user_ids`). Ordering must not change: CHAFF first (cheapest, no allocation) → hard payload limit (32 KiB) → HELLO/message. Chaff `0x00` and malformed frames are dropped and never reach Redis.

Capability negotiation: `SERVER_CAPABILITIES` in `protocol.rs` is a fixed 4-item list (`hello-v1`, `spqr-ratchet`, `pq-v2`, `receipt-batches-v1`) that must match `packages/shared/src/transport.ts` and the Node WSS gateway. Removing a capability there disables that feature on both relays.

## 8.5 Redis envelope

Upstream (sidecar → Node), publish to `nyx:upstream:<op_code>`:

```json
{ "user_id": "…", "device_id": "…", "op_code": 1, "payload": "<base64url>" }
```

Downstream (Node → sidecar) on channel `nyx:downstream`:

```json
{ "user_id": "…", "user_ids": ["…"], "device_id": "…", "op_code": 1, "is_datagram": false, "payload": "<base64 or base64url>" }
```

`user_ids` (optional) broadcasts to several users; an empty list falls back to `user_id` and never becomes a broadcast. `device_id` (optional) narrows delivery to one device. The sidecar decodes base64url or standard base64 payloads.

## 8.6 Opcodes (keep in sync!)

Hardcoded in `protocol.rs`: CHAFF/AUTH `0x00`, ACK `0x06`, KICK `0x07`, HANDSHAKE `0x0A`, HELLO `0x0B`. The canonical source is `packages/shared/src/transport.ts` — update both when adding opcodes. Opcode `99` is the internal sidecar disconnect event the API listens on, not a client opcode.

## 8.7 Metrics

The sidecar serves a loopback-only Prometheus endpoint (`TRANSPORT_METRICS_ADDR`) with fixed-enum labels only (no userId/IP can reach a time series): `nyx_transport_connections_total`, `nyx_transport_auth_total`, `nyx_transport_auth_failures_total`, `nyx_transport_session_kicks_total`, `nyx_transport_rejected_frames_total`, `nyx_transport_relay_published_total`, `nyx_transport_downstream_total`, `nyx_transport_bytes_total`, `nyx_transport_active_sessions`, `nyx_transport_uptime_seconds`, and the histogram `nyx_transport_ingress_seconds`.

## 8.8 Certificate pinning (dev)

- Local runs generate a self-signed cert and print its SHA-256 hash in the startup banner.
- Copy the printed hash into `web/.env` as `VITE_TRANSPORT_CERT_HASH`; the browser pins it via `serverCertificateHashes`. Pinning is driven by the variable itself, not the build mode: a production build that sets it (the sim stack does) pins the self-signed cert, while real production leaves it unset and relies on CA trust through `rt.nyx.example`.
- Regenerating the cert requires updating the hash in `web/.env` (the `e2e-chrome` CI job does this automatically by parsing the banner).

## 8.9 Deployment

- Runs under pm2 as `nyx-sidecar` (`--cwd /root/nyx-app/server`), rebuilt by CI on every deploy (`cargo build --release`), binary shipped in the deploy zip.
- Prod `.env` supplies `JWT_SECRET`, `REDIS_URL`, `TRANSPORT_PORT`, and `NYX_AT_REST_PEPPER`; `NODE_ENV=production` makes a missing pepper a boot error.

## 8.10 Fuzz & tests

```bash
cd server/transport-sidecar
cargo test                                        # protocol + session registry + 20k iteration campaign
NYX_FUZZ_SECONDS=3600 cargo run --release --bin fuzz-framing   # gate ≥1 hour
```

Targets: frame classification/buffer parsing (incl. `length = u32::MAX`, chaff with an incomplete payload, empty payload), HELLO parsing limits, and a **differential** check against an independent reference implementation (`reference_forward`). Deterministic xorshift64* seeds (no `Math.random`/OS RNG); a finding prints the seed + input and exits non-zero.

## 8.11 Known limitations

- No sequence numbers across reconnects (order comes from server `seq` / timestamps in the UI).
- If the sidecar is down, WebTransport fails; the client retries a few times (`WT_MAX_FAILS`), then switches to the WSS fallback (`/socket.io`, served by `nyx-relay` or the API) for the session (`VITE_FORCE_WSS=1` or `localStorage.nyx_force_wss=1` forces it up front).
- Session registry is in-memory; a sidecar restart forces all clients to reconnect.
