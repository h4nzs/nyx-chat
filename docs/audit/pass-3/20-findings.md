# Pass 3 — New discoveries

Pass 1 and pass 2 findings were not repeated; see `10-delta.md` §A–B.
All of the findings below come from the code read on this pass and given
`berkas:baris`.

---

## N3-01 (Medium, high confidence) — client-writeable "conversation participant" evidence

**Concise.** Pass 2 fix replaces "client declaration" with three proofs
server: membership row, tagged receipt, and **row `SessionKey`**.
The first two cannot be written without rights. The third one can.

**Bukti.**

```ts
// server/src/routes/sessionKeys.ts:46-66
const conversation = await prisma.conversation.findUnique({ where: { id: conversationId } })
if (!conversation) throw new ApiError(404, 'Conversation not found')
await relaySessionKeys(conversationId, sessionId, keys)   // ← without membership check
```

```ts
// server/src/utils/sessionKeys.ts:36-48
const keyRecords = keys.map(k => ({
  conversationId, sessionId,
  deviceId: k.deviceId,          // ← deviceId is arbitrary, don't check who it belongs to
  encryptedKey: Buffer.from(k.encryptedKey, 'base64url'),
  ...
}))
await db.sessionKey.createMany({ data: keyRecords })
```

`router.use(requireAuth)` just ensures **session exists**; no inspection
that the caller is a member of the conversation, its creator, or the owner of `k.deviceId`.
Compare that to `GET /:conversationId/devices/:deviceId` right above it
memang memverifikasi `device.userId === req.user.id` (`sessionKeys.ts:13-20`).

**Therefore** `isConversationParticipant()` (`conversationParticipants.ts:78-104`)
gives `true` to anyone who already wrote one line `SessionKey` on
that conversation, and the following gate becomes passable:

| Gate | Effects if membership is faked |
|---|---|
| `message:view_once_opened` (`realtimeHandlers.ts:946-957`) | `isRecipient = true`; in 1:1 message line **deleted for both parties** (`:986-989`) → other person's view-once is lost before being read (denial/deletion of data). Need the correct `messageId`. |
| `typing` fan-out (`:555-570`) | Can send a "typing" indicator containing the sender's `userId` to any id in the conversation. |
| `session:fulfill_response` (`:640-647`) | Fulfiller passes; relay only to `requesterId` which must also be a participant → limited impact. |
| `collectPresencePeers` (`presencePeers.ts:112-119`) | Writing the line `SessionKey` with `deviceId` **victim's** puts the victim on the attacker's peer list (and vice versa) → the attacker can `presence:subscribe` to the victim's online status without ever sharing the conversation. Requires victim `deviceId` (available in public bundle). |

**Why the test doesn't catch.** `conversationParticipants.test.ts` mem-*fake*
`sessionKey.findFirst` as "existing evidence"; there's no test
checks if the client is allowed to **write** that line. Same pattern as pass 2:
gate is right, the source of the evidence was not checked for ownership.

**Minimum fix.** On `POST /:conversationId/ratchet`:

1. reject if the caller is not a participant (`isConversationParticipant`) and is not
   builder in a bootstrap window — or, more simply and consistently with
   `groupAccess.ts`: require the same proof as `/api/groups/*`;
2. reject `deviceId` as not a calling device **unless** it is a participant and
   the device belongs to another proven participant;
3. limit `keys.length` (currently unlimited).

**Test that catches it.** One test: user C (not a participant) `POST /api/session-keys/<conv A-B>/ratchet` → 403; then `message:view_once_opened` in
conv it → rejected.

**Important note.** Closing N3-01 **does** not undo REG-1/REG-2 fixes:
Both paths use the same evidence, only the evidence becomes Eligible
trusted after the above endpoints are guarded.

---

## N3-02 (Low, high confidence) — OTPK is not consumed on the regenerate path

```ts
// web/src/utils/crypto.ts:3237-3252
if (otpkId !== undefined) {
  try {
    const { worker_x3dh_v2_recipient_regenerate } = await getWorkerProxy()
    return await worker_x3dh_v2_recipient_regenerate({ ... })   // ← return early
  } catch (e) { console.error('[X3DH v2] Gagal regenerate OTPK:', otpkId, e) }
}
...
if (otpkId !== undefined) {
  await deleteOneTimePreKey(otpkId)    // ← is only achieved on non-regenerate paths
}
```

The normal path deletes the local prekey after successful derivation; path
regenerate — which is actually used every time `otpkId` exists — never
achieve it. As a result `db.preKeys` stores the rows that the server has already consumed
(`DELETE ... RETURNING` in `keys.ts:406-416`), and the same handshake can be
re-derivative whenever the payload is played back.

Limited impact because OTPK PQ **can indeed be regenerated from `masterSeed`
(see N3-03)** and `messagePipeline.ts:347-350` do not reprocess X3DH if
state ratchet already exists. Fixed defect: "one time use" accounting is not reflected in
storage, and its behavior differs from the normal path for no reason.

**Fix.** Move `deleteOneTimePreKey(otpkId)` to `finally` (or call
before `return`).

---

## N3-03 (Info/Low, high confidence) — deterministic & endian-dependent OTPK

```ts
// web/src/workers/crypto.worker.ts:1536-1551 (pembuatan)
const idBytes = new Uint8Array(new Uint32Array([keyId]).buffer)   // host-endian
seedInput.set(new TextEncoder().encode("OTPK"), masterSeedBytes.length)
...
pqSeedInput.set(new TextEncoder().encode("pq-otpk"), masterSeedBytes.length)
pqSeedInput.set(idBytes, masterSeedBytes.length + 7)
```

OTPK (both classic and PQ) is not random: all derivatives are `masterSeed` + `keyId`.
I compared creation of (`:1536-1551`) with regeneration
(`:981-987`) and **both consistent** — so this is not a functional bug.

What's worth noting as a consequence, not a bug:

1. "one-time prekey" gives no post-compromise properties beyond `masterSeed`:
   whoever holds the seed can re-lower the entire OTPK. This
   consistent with NYX design (identity key is also a seed instance), but meaningful
   X3DH's forward secrecy claim relies entirely on seed + key confidentiality
   session in memory.
2. `new Uint32Array([keyId]).buffer` follows host endianness. All targets
   practically little-endian, but a vault exported from a big-endian platform
   will not regenerate the same OTPK — handshake failure without a message
   clear. Use `DataView.setUint32(0, keyId, true)` if you want to be deterministic
cross platform.

---

## N3-04 (UNVERIFIED) — `pqSignature` bundle is not used; Is KT enforced?

`establishSessionFromPreKeyBundle` requires `signedPreKey.pqSignature` **is present**
(`crypto.ts:3136-3138`) but never verified it; comments
`:3176-3179` states "signed prekey v2 authentication is built into ML-DSA
handshake." That's true for the handshake: the transcript binds `ctSpk` and
`signingKeyV2` is the initiator, and KEM to `pqIdentityKey` binds the recipient's identity
— so that SPK exchange alone does not produce a shared secret.

What **I haven't proven yet**: does `fetchPreKeyBundle` reject the bundle
The `signingKeyV2` does not match the KT log. If only warn (path
`observePeerIdentityKey` returns `changed` → `console.warn` + toast, not
rejection, `crypto.ts:3151-3154`), then on **first contact** — when the pin is not yet
Yes — a malicious server can serve a replacement bundle and read the plaintext
first message without warning.

**That will confirm:** read `fetchPreKeyBundle` → did he call
`verifyKtBundle` and whether the result `unavailable`/`unverifiable` stops
handshakes; then one end-to-end test with the bundle `signingKeyV2`
different from logs.
