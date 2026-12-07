# Pass 4 — New discoveries

Pass 1–3 findings were not repeated; see `10-delta.md` §A–B. All findings below
comes from the code read on this pass and is assigned `berkas:baris`.

---

## N4-01 (Medium, high confidence) — anchor `issuedByServer` printed via line without validation

**Concise.** Pass 3 closes membership printing via the ratchet endpoint, then
introduces a new anchor: row `SessionKey` marked `issuedByServer: true`
that the **server** writes when the conversation is created. Endpoint ratchet is now tight,
but the creation endpoint — the only one allowed to write that anchor — **does not
validate `deviceId` at all**. Stronger anchors are guarded by paths
which is weaker.

**Bukti.**

```ts
// server/src/routes/conversations.ts:199-226 (in creation transaction)
const { sessionId, initialKeysPerDevice, initiatorCiphertextsPerDevice } = initialSession;
const keyRecords = [];
for (const deviceId in initialKeysPerDevice) {          // ← deviceId of the client
  const encryptedKey = initialKeysPerDevice[deviceId];
  if (typeof encryptedKey !== 'string') continue;
  keyRecords.push({
    conversationId: convo.id,
    deviceId,                                          // ← without owner/participant checks
    sessionId,
    encryptedKey: Buffer.from(encryptedKey, 'base64'), // ← without checking size/shape
    initiatorCiphertexts: …,
    issuedByServer: true                               // ← anchor participant evidence
  });
}
```

```ts
// server/src/utils/conversationSchemas.ts:47-53
export const initialSessionSchema = z.object({
  sessionId: z.string(),
  initialKeysPerDevice: z.record(z.string(), z.string()),      // without number stamp,
  initiatorCiphertextsPerDevice: z.record(z.string(), z.string()), // no regex, no max
})
```

Compare this to the newly written guard for the ratchet endpoint
(`sessionKeyRelayGuard.ts:70-105`: stamp **500** key, `deviceId` ≤128,
`encryptedKey` base64url ≤**8 KB**, duplicates merged) and with checking
device there (`:196-219`: device must be real **and registered**).
None of those rules exist in the build path.

**Scenario.** Authenticated users (sandbox verification only limits the number
chats per day, not payload size) send:

```json
POST /api/conversations
{ "userIds": ["<dirinya>"],
  "initialSession": { "sessionId": "x",
    "initialKeysPerDevice": { "<deviceId korban>": "AAAA…" },
    "initiatorCiphertextsPerDevice": {} } }
```

- `allUserIds` = himself → no `conversation:new` to the victim
  (`conversations.ts:238`), no membership line (token only for
  `userIds` assigned `deliveryTokens`), **no notification whatsoever**.
- Fixed line `SessionKey(conversation, device korban, issuedByServer: true)`
  written, because FK only requires that `Device.id` exists — and `deviceId` is the victim
  publicly available via prekey bundle.
- Chain effect, all using the same evidence:
  | Jalur | Akibat |
  |---|---|
| `presencePeers.ts:88-140` | `mySessions` (the device's sessionKey) and `sessionPeers` (the conversation's sessionKey) make **the attacker and victim appear to each other as peer presence** — without ever sharing a conversation that the victim consented to. |
  | `conversationParticipants.ts:93-100` | The victim is considered a participant in that conversation → `typing` from the attacker passes the filter and is sent to the victim. |
  | `sessionKeyRelayGuard.ts:120-134` | The victim becomes a "proven participant" via `issuedByServer`, so the attacker can write ratchet lines for the victim's device in the conversation. |
  | `viewOnceRecipients.ts:78-95` | The view-once recipient list for that conversation could include the victim (if the attacker sent messages to it). |

- Without caps, one request can also write tens of thousands of lines (body 1 MB,
  `app.ts:271`) in one transaction — swelling DB/`SessionKey` which is not
  never cleared except by sweeper `expiresAt` (that column is NULL in path
  this).

**Why the test doesn't catch.** `sessionKeyRelayGuard.test.ts` test endpoint
ratchet; `conversationCreateSchema.test.ts` locks the key that survived Zod,
not the value. No test sends another user's `deviceId` to
`POST /api/conversations`.

**Minimum fix.** Reuse validator guard for this path:

1. stamp the number of keys (500) and length `deviceId`/`encryptedKey` (base64url, 8 KB);
2. `deviceId` must belong to `userIds` **or** caller — one query
   `device.findMany({ id: { in } , select: { id, userId } })` then reject
   a device whose owner is not present in `allUserIds`;
3. reject if there is no valid device (do not write a blank line).

**Test that caught it.** `POST /api/conversations` with
`initialKeysPerDevice` contains the third user's `deviceId` → **400/403**, and
no line `SessionKey` is written; then `collectPresencePeers(korban)`
does not contain attackers.

**Note.** This does not invalidate REG-1/REG-2/N3-01: the mechanism is correct, only
the anchor source needs the same validation.

---

## N4-02 (Low, high confidence) — "ratchet is alive again" is not yet true; the anchor only proves the recipient

**Exhibit 1 — no caller.**

```
$ grep -rn "ensureAndRatchetSession" web/src server/src
web/src/utils/crypto.ts:1042:export async function ensureAndRatchetSession(...)
```

There is not a single caller on the client (not store, not `messagePipeline`,
not UI). `CHANGELOG.md` (section 2026-11-01) wrote "`ensureAndRatchetSession`
come back to life using the same sealer", and `docs/audit/pass-3/40-fixes.md`
mentions "the ratchet endpoint was reused via a valid route". The truth:
The endpoint is **secure** and **can** be used, but not yet used.

**Exhibit 2 — anchor proves recipient, not maker.** Sealer passes
self-calling device:

```ts
// web/src/utils/crypto.ts:975-977
if (uId === myId && bundle.identityKey === myIdentityKeyB64) continue;
```

and the build path just sends peer `userIds`:

```ts
// web/src/store/conversation.ts:592
const built = await buildInitialSessionForConversation([peerId]);
```

As a result, for the newly created 1:1: **peer has** row `issuedByServer`
(legitimate proof), while the **creator doesn't have** any lines — none
Membership is tokenized for 1:1, and the receipt only comes after the recipient signs it
already read. If `ensureAndRatchetSession` is called today, chat creator
will receive `403 SESSION_KEY_NOT_PARTICIPANT` from its own guard
(`sessionKeyRelayGuard.ts:157-161`), while the invited party passes.

**Impact.** None at runtime now (function not called), but:
CHANGELOG's claims are misleading, and anyone who turns on that function will
found a failure that looked like a network bug.

**Improvement.** Choose one: (a) remove the function + its claim, or (b) include it
manufacturing device (and its other devices) in `userIds` when sealing,
so that the line `issuedByServer` is also there for the creator — needs a decision because
sealing to the device itself means the server stores the key for the device
pengirim.

---

## N4-03 (Low, high confidence) — 32 KB limit on bidi lines only; uni reads without stamp

**Bukti.**

```rust
// server/transport-sidecar/src/main.rs:697-720 (bidi: stamp BEFORE allocation)
let header_kind = classify_inbound(op_code, length, MAX_BIDI_PAYLOAD_BYTES);
match header_kind {
    InboundHeader::TooLarge => { metrics_stream.rejected(RejectReason::TooLarge); return; }
    ...
}
let mut payload = vec![0u8; length];
```

```rust
// server/transport-sidecar/src/main.rs:795-806 (uni: read ALL first)
let mut buffer = Vec::new();
let mut chunk = [0u8; 4096];
while let Ok(Some(n)) = stream.read(&mut chunk).await {
    buffer.extend_from_slice(&chunk[..n]);
}
// server/transport-sidecar/src/main.rs:866
match parse_inbound_frame(&buffer, usize::MAX) {   // ← unlimited
```

`ServerConfig` doesn't set transport limits at all:

```rust
// server/transport-sidecar/src/main.rs:229-232
let config = ServerConfig::builder()
    .with_bind_address(bind_addr)
    .with_identity(identity)
    .build();
```

**Why this is real, not theoretical.**

- The client **does** use uni stream (`web/src/workers/transport.worker.ts:76-84`,
  `createUnidirectionalStream` + 5-byte frame header), so this path is alive.
- Payload >32 KB on uni path **forwarded** to `nyx:upstream:<opcode>` as
  base64 (+33% size) — violates the “32 KB hard limit” contract
  documented in `protocol.rs:56` and tested for bidi only
  (`classify_orders_chaff_before_size_and_hello`).
- Memory: one authenticated client can open multiple uni streams and hold
  `Vec` per stream until the stream is closed; sidecar is a single process that
  serves **all** users, and the VPS is 8 GB (docs/26 §26.9).

**Minimum fix.** On uni path, maximum read
`FRAME_HEADER_BYTES + MAX_BIDI_PAYLOAD_BYTES` byte; if the stream is still
send after that, mark `TooLarge` and stop reading (don't
unlimited `extend_from_slice`). Equivalent alternative: `.take(limit)` on stream.

---

## N4-04 (Info) — "half" URL tickets are treated like no tickets

```rust
// server/transport-sidecar/src/main.rs:554-560
let (user_id, device_id, auth_method) = if let (Some(uid), Some(did)) =
    (ticket_user_id, ticket_device_id)
{ … } else {
    // fallback to bidi auth stream
```

Tickets that are valid but without claim `deviceId` (or vice versa) are not used;
The client must then perform bidi auth. This is fail-closed and not a bug, however
the behavior is undocumented: the operator issued the ticket without
`deviceId` will see all connections using the BWH line, not the ticket line.
