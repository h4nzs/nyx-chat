# 04 — Crypto Protocol Specification

> **Single current format (pre-launch).** These formats and primitives are the only formats the current clients read and write. Old formats are rejected or deleted, not kept behind fallback readers (`docs/38`, `docs/45). Changing a wire format still needs an explicit security review and a client + server release together.

Most cryptographic code runs in `web/src/workers/crypto.worker.ts` (monolithic by design); the main thread reaches the worker catalogue only via `web/src/lib/crypto-worker-proxy.ts`.

Deliberate exceptions that use libsodium directly on the main thread: the biometric vault (`biometricUnlock.ts` — BLAKE2b + XChaCha20-Poly1305), `contactStore.ts` / `groupPseudonyms.ts` (BLAKE2b and random member tokens), and `backupFormat.ts` (backup KDF). Do not add new main-thread primitives without a documented reason.

## 4.1 Primitives

| Purpose | Primitive |
|---|---|
| Symmetric encryption | XChaCha20-Poly1305 (IETF) |
| Key exchange | PQX3DH — X25519 + **ML-KEM-768 via X-Wing** |
| Hashing / KDF | Argon2id (vault 128MB/4 iter; blind index 64MB/3 iter; panic 19MB/2 iter), BLAKE2b |
| Signatures | **ML-DSA-65** only (`signingV2`, `sigV: 2`); no Ed25519 path |
| Ratchet | SPQR braid v2 (1:1); group Sender-Key ratchet; Burner PQ-DR |
| Attachment stream | libsodium secretstream (xchacha20poly1305) |

## 4.2 Canonical XChaCha envelope

`base64url( nonce(24) || ciphertext )` — produced by the worker ops `xchacha_seal` / `xchacha_open`.

**These** use this envelope (single implementation, do not fork):
- story payloads (`storyCrypto.ts`), call signaling (`encryptCallSignal`), profile blobs (`encryptProfile` worker op).

Shadow Vault **structural** text (`shadowVaultDb.ts`) is *not* sealed with `xchacha_seal`: it goes through the at-rest `ENC1:` path (§4.8, `encrypt_session_key` keyed by `masterSeed`). The bytes are also XChaCha20-Poly1305 with a 24-byte nonce, but the keying and helper differ — do not treat the two as interchangeable.

Exception: `biometricUnlock` uses a separate `{ciphertext, iv}` ORIGINAL-base64 envelope with a PRF-normalized key — intentional, do not merge.

## 4.3 Key bundle format (`ENCRYPT_DATA` / `DECRYPT_DATA`)

Stored encrypted private-key bundle (IndexedDB `kvStore.nyx_encrypted_keys`):

```
"salt" . "." . JSON({ iv: number[], data: number[] })
```

- `iv` and `data` MUST be plain number arrays produced by `Array.from(...)`. `JSON.stringify` of a `Uint8Array` yields `{"0":…}` and silently breaks decryption. This exact bug has happened twice — leave it.
- `DERIVE_KEY` (Argon2id, vault config) derives the KEK from password + salt.
- The plaintext JSON contains base64url fields: `pqEncryption`, `pqSignedPreKey`, `signingV2` (ML-DSA-65 secret key), `masterSeed`. There are no X25519/Ed25519 private keys: device identity is X-Wing + ML-DSA-65 only.

## 4.4 PQX3DH (X3DH + X-Wing)

- Initiator (`x3dh_v2_initiator`): requires `pqIdentityKey`, `signedPreKey.pqKey`, and `signingKeyV2`. There is no per-field signature: authentication lives in the bundle signature (server) and the handshake signature below. It runs `crypto_kem_xwing_enc` against the PQ identity / signed pre-key / optional one-time pre-key, derives `sessionKey = BLAKE2b-256(ss_id ‖ ss_spk [‖ ss_otpk])`, signs the transcript with ML-DSA-65 (`PQ_V2_DOMAINS.HANDSHAKE`), and outputs serialized `initiatorCiphertexts` (`packages/shared/src/pqHandshake.ts`): `[magic 0x4e][version 0x02][flags][pad][ctId][ctSpk][ctOtpk?][signature]` (each `ct` is 1120 bytes; signature 3309 bytes; the transcript binds initiator `signingKeyV2`, responder `pqIdentityKey`, and every ciphertext).
- Recipient (`x3dh_v2_recipient` / `x3dh_v2_recipient_regenerate`): reverses it and **verifies the ML-DSA-65 transcript signature against the initiator's `signingKeyV2` before deriving or using any state**. OTPK private keys are stored by `generate_otpk_batch` as a sealed JSON object `{pq: number[]}` (X-Wing secret key).
- The resulting `sessionKey` seeds the 1:1 SPQR braid (`spqrAuthKey`, direction `A2B`/`B2A`); `dr_init_alice` / `dr_init_bob` initialize the stored session record (§4.5).
- A bundle without `signingKeyV2` is rejected by the client (`X3DH v2 required: peer bundle has no signingKeyV2`); the legacy `x3dh_*` worker ops no longer exist.

## 4.5 Ratchet (1:1, SPQR braid v2)

SPQR braid v2 is the **only** 1:1 message wire. There is no v1 header, no version negotiation (`ackV` is gone), and no client kill switch. The relay capability `spqr-ratchet` stays in `SERVER_CAPABILITIES` on both relays because the relay uses it to allow braid frames, but it does not choose the message format. A message without a braid root fails visibly, never silently.

- **Header wire:** `{ v: 2, b: [frame…] }` (`web/src/lib/spqrWire.ts`) — 1–16 frames per message, each frame base64url, at most 4096 characters. There is no `kemPk`/`ct`/`n`/`pn`; the braid handles sequence and message keys.
- **Session state:** `DoubleRatchetState` (serialized, client-side fields `spqrAuthKey`, `spqrDirection`, `pendingHandshake`, `peerSessionConfirmed`) is stored **encrypted at rest** via `storeRatchetStateSecurely` (masterSeed → `encrypt_session_key` worker op, archived slots in `keychainDb.ts`). The braid state lives per conversation in the KvStore under `nyx_spqr_state_v1:<conversationId>`, sealed with `ENC1:` and marked `v: 2`; writes are coalesced for 250 ms (`SPQR_STATE_WRITE_DEBOUNCE_MS`). Previous session braid states are archived and tried before failing a decrypt.
- **Message key and ciphertext:** `spqr_ratchet_init` / `spqr_ratchet_encrypt` / `spqr_ratchet_decrypt` wrap the WASM module (`packages/spqr-wasm/dist/spqr.wasm`, loaded lazy by URL). `spqrSendStep`/`spqrRecvStep` return the message key and braid frames; the sealed payload is XChaCha20-Poly1305 with a 24-byte nonce and padding to a multiple of 8192 bytes. The stored `mk` is reused for duplicate/own messages (MK cache).
- **Sealed payload:** `{ content, senderId, senderDeviceKey, ackKem?, ktG? }` — `ackKem` is the sender's current `KEMr`, `ktG` is the KT gossip tree head (`treeHeadField`), both authenticated by the AEAD and inside the padded block. The wire wrapper is `{ dr: header, ciphertext, x3dh? }`.
- **x3dh-until-confirmed:** when the initiator creates a session, `dr_init_alice` + `spqr_ratchet_init` set `spqrAuthKey = sessionKey` and `spqrDirection = 'A2B'`. The `x3dh` handshake is attached to every message until the first incoming reply decrypts under the current session (`pendingHandshake` cleared, `peerSessionConfirmed: true`, `drProtocol.ts`). The receiver derives with `x3dh_v2_recipient` (or `_regenerate` for an OTPK), sets `spqrDirection = 'B2A'`, rotates the stored braid state for the new session, and stores the state; a lost first message can be recovered from any later one because the derivation is deterministic.
- **Own-message decryption:** self messages first try the stored `mk`; if that fails, the normal SPQR path runs. If an own message still cannot decrypt, it is shown as `waiting_for_key` (retryable), never as an error bubble. After more than 3 decrypt failures the client auto-sends a `PROTOCOL_RESET` (`store/message.ts`) and the peer rotates keys; a receiver that lost state long ago can also recover through this path.
- **No fallback:** `decryptMessage` rejects any non-v2 header (`ratchet header is not v2 (old format)`) and any session without `spqrAuthKey`/`spqrDirection` (`spqr: this session has no braid root`). The `dr_ratchet_encrypt`/`dr_ratchet_decrypt` worker ops remain in the catalog but have no caller on the message path.

## 4.6 Group sender-key ratchet (v2, libsignal model)

- **Sender state** `{ CK, N, initialCK, chainId, metadataKey, ... }` per conversation; **receiver state** one per `(conversation, senderDeviceKey)` carrying `{CK, N, eraCK, chainId, metadataKey, skippedKeys, signingKeyV2, senderKeyId}` — both live in the SQLite `KeyStore` (`groupSenderStates` / `groupReceiverStates`), **encrypted at rest** (`ENC1:` prefix in `keychainDb.ts`). Era changes archive the old receiver state (max 5, `#era_<chainId>` ids).
- **Era identity:** `chainId` is a RANDOM 64-bit value minted with each era (`group_init_sender_key` returns `{senderKeyB64, chainIdB64, metadataKeyB64}`) — not derived from the chain key. The `metadataKey` (256-bit) takes group metadata **out of the chain**: metadata v2 = `{v:2, kind:'group_metadata', sigV:2, chainId, ct (canonical XChaCha20-Poly1305 envelope), signature, senderDeviceKey, senderKeyId}`. `sigV` is always `2` (ML-DSA-65); a wrapper without `sigV === 2` or a missing `senderKeyId` is rejected. `senderId` is not written or read.
- `group_ratchet_encrypt` / `group_ratchet_decrypt` / `group_decrypt_skipped` handle the ratchet (skipped message keys live **inside the receiver record**, `sender_message_keys` style). Distribution goes through the single `sendGroupSenderKeyDistribution` path. Wire shape (`packages/shared/src/groupEnvelope.ts`): **v5 only** — `[0x05][u8 uidLen][senderUserId][chainId(8)][u32 iter][CK(32)][metadataKey(32)][senderKeyId(8)][signingKeyV2(1952)][signature(3309)]`. Sealing per device (`pq_box_seal_v2`) proves nothing about the author — anyone holding the recipient's device key can seal a payload for it — so v5 carries the sender's account id and an ML-DSA-65 signature over `BLAKE2b-256("NYX-PQ-GROUP-ENVELOPE-V5" ‖ u32be(convLen) ‖ conversationId ‖ unsigned prefix)` (context `NYX-PQ-GROUP-ENVELOPE-V5`). `senderKeyId` stays `BLAKE2b-256("NYX-PQ-GROUP-V4" ‖ signingKeyV2)[:8]`; the `V4` label names the group suite, not the envelope version. On receive the client verifies the signature, then anchors the claimed account to the sealing device through that account's prekey bundle (`GROUP_ENVELOPE_SENDER_UNVERIFIED` on mismatch) and cross-checks the pseudonym map when metadata is already decrypted (`GROUP_ENVELOPE_PSEUDONYM_MISMATCH`); only then does it bind a receiver state carrying `senderUserId`. Message decryption compares the plaintext author against that verified account (`GROUP_SENDER_IDENTITY_MISMATCH`), and a metadata-driven audit drops receiver states whose pseudonym belongs to another account. Cost measured on the dev box: ML-DSA-65 verify ~8 ms (p95 ~10 ms), sign ~40 ms, digest ~1 ms — distributions are rare, so this is not on the message hot path. Key envelopes travel through the group mailbox (`docs/37` §37.3.2); `group:fulfilled_key` (client-side fan-out; the server stays blind) is only the fallback when metadata/token is not in the store yet. **v1 (36 B), v0 (32 B), and the unsigned v2/v3/v4 shapes are no longer readable** — `handleGroupKeyDistribution` accepts only v5 and any other length/version byte is dropped **with a warning + a system message + toast in the UI** ([2026-10 legacy purge], `docs/38`; see `docs/45` §45.3.1). Clients that predate v2 therefore cannot join a new era and their users see it, instead of silently losing group messages. Two mechanisms keep that from staying invisible: a new service worker **forces one page reload per tab per session** (the page otherwise keeps running the old bundle), and the server can refuse too-old clients outright with `426 CLIENT_TOO_OLD` when the operator sets `MIN_CLIENT_VERSION` (`docs/10` §10.14, `docs/12`).

## 4.7 Burner protocol (PQ-DR)

- Guest/host handshake (`burner_dr_init_guest` / `burner_dr_init_host`) then `burner_dr_encrypt` / `burner_dr_decrypt`. Room keys are exchanged via the `burner:*` socket events; rooms can be terminated by the host (`burner:terminated:<roomId>` Redis flag).

## 4.8 At-rest encryption (`ENC1:`)

IndexedDB keychain values are wrapped: `"ENC1:" + base64url(worker_encrypt_session_key(bytes, masterSeed))`.

- Applied to: group chain keys, group skipped keys, group receiver states, story keys, 1:1 braid state rows `nyx_spqr_state_v1:*`, and text fields sealed through `sealLocal*` (`localAtRest.ts`). 1:1 ratchet state, session keys, and message keys use the same `encrypt_session_key` primitive stored as sealed binary rows via their own helpers.
- `decryptValueAtRest` returns `null` when the value lacks the `ENC1:` prefix or decryption fails. A bare value without the prefix is not readable; there is no plaintext fallback.
- **Fail-closed on write** ([audit D7, 2026-10-27]): `encryptValueAtRest` **throws** `AtRestSealUnavailableError` when `masterSeed` is unavailable, and lets worker errors propagate; it never returns the plaintext. Callers must skip the write (or let the error abort that row) — the `sealLocal*` helpers in `localAtRest.ts` inherit this, so a locked vault means the structural field is **absent**, not plaintext. `saveKtIdentifier` and `upsertContact` skip their write with a warning instead of downgrading.

## 4.9 Attachment encryption

- `file_encrypt`: secretstream — output = `header || chunk(1MB)…` with `TAG_FINAL` on the last chunk. Output size = `header + sourceLength + numChunks × ABYTES`; the worker allocates once and streams (no full-file accumulation).
- `file_decrypt` reverses it. Keys are random 32-byte values delivered inside the E2EE message metadata.

## 4.10 Traffic cover

- Every user message is padded to a multiple of **8192 bytes** before encryption (`PADDING_BLOCK_SIZE - 40`, then 24-byte nonce + 16-byte tag) to defeat size analysis. The payload fields (`ktG`, `ackKem`) go inside this padded block, not the header wire.
- Idle WebTransport connections emit 1000-byte random datagrams every ~3s (`CHAFF` opcode 0x00 — ignored by the sidecar). Real frames are never delayed by chaff.

## 4.11 Worker operation catalog (50 ops)

| Op | Purpose |
|---|---|
| `DERIVE_KEY` | Argon2id KEK from password + salt |
| `ENCRYPT_DATA` / `DECRYPT_DATA` | Private-key bundle wrap/unwrap |
| `registerAndGenerateKeys` / `retrievePrivateKeys` / `restoreFromPhrase` / `recoverAccountWithSignature` / `getRecoveryPhrase` / `reEncryptBundleFromMasterKey` | Identity lifecycle (BIP39 phrase → keys; mints `signingV2`) |
| `ml_dsa_keygen` / `ml_dsa_get_public_key` / `ml_dsa_sign` / `ml_dsa_verify` | ML-DSA-65 primitives (PQ v2 signatures) |
| `generateSafetyNumber` | Safety-number fingerprint |
| `hashUsername` | Blind index (Argon2id 64MB) |
| `minePoW` | Proof-of-work puzzle |
| `crypto_secretbox_xchacha20poly1305_easy/_open_easy` | Raw AEAD primitive |
| `xchacha_seal/_open` | **Canonical envelope** (§4.2) |
| `pq_box_seal_v2/_open` | X-Wing hybrid sealing |
| `x3dh_v2_initiator` / `x3dh_v2_recipient` / `x3dh_v2_recipient_regenerate` | PQX3DH v2 handshake (§4.4) |
| `dr_init_alice` / `dr_init_bob` / `dr_ratchet_encrypt` / `dr_ratchet_decrypt` | Session record init (`dr_ratchet_*` have no caller on the message path) |
| `spqr_ratchet_init` / `spqr_ratchet_encrypt` / `spqr_ratchet_decrypt` | 1:1 ratchet (braid SPQR, §4.5) |
| `group_init_sender_key` / `group_ratchet_encrypt` / `group_ratchet_decrypt` / `group_decrypt_skipped` | Group ratchet |
| `burner_dr_init_guest` / `burner_dr_init_host` / `burner_dr_encrypt` / `burner_dr_decrypt` | Burner PQ-DR |
| `file_encrypt` / `file_decrypt` | Attachments |
| `encryptProfile` / `decryptProfile` / `generateProfileKey` | Profile blobs |
| `encrypt_session_key` / `decrypt_session_key` | At-rest key wrapping |
| `generate_otpk_batch` | One-time prekeys |
| `generate_random_key` | Random 32B keys |
| `panic_hash` | Panic-password hash |

## 4.12 Worker proxy contract

- Requests: `{ id: uuid, type, payload }` via `postMessage`; payloads use typed arrays and **transferables** where safe (responses always transfer top-level buffers). `ENCRYPT_DATA` is the exception: its frozen bundle JSON carries `number[]` by design (§4.3).
- Responses: `{ id, success, result | error }`. Pending requests have timeouts (120s default; 600s file ops; 300s PoW) — a hung worker rejects instead of hanging the caller.
