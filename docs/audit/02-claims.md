# 02 — Claims Audit (README/docs vs code)

Each row = claim the repo created, then verification status. `VERIFIED` only when I read the code path itself.

| # | Claim | Source | Status | Evidence / notes |
|---|---|---|---|---|
| C1 | The server never receives the message plaintext | README | **VERIFIED** | `Message.content` is populated from the client payload as is (`realtimeHandlers.ts:343-370`); there is no decryption path on the server. `server/src/lib/sodium.ts` is only used for at-rest/relay seals, not for opening messages. |
| C2 | Username is hashed Argon2id **client-side**, server only stores `HMAC(pepper, hash)` | README §1, §2 | **VERIFIED** | Worker op `hashUsername` (`crypto.worker.ts:1285`) Argon2id 64 MB; `identifierLookupCandidates()` only returns HMAC (`atRestSecrets.ts`), and comment R5 states the raw value is no longer a candidate. |
| C3 | No saved email/phone/userAgent/IP | README, docs/28 | **VERIFIED (schema)** | `RefreshToken` does not have `ipAddress`/`userAgent` (`schema.prisma`); rate-limit key = `clientIpTag()` (HMAC). No email/phone column found in schema. |
| C4 | Profiles ("Ghost Profiles") are locally encrypted, server-only blobs | README §3 | **VERIFIED** | `User.encryptedProfile String?`; no decryption on server (grep `decryptProfile` only on `web/`). |
| C5 | Mandatory PQ: bundle without `signingKeyV2` rejected by client | README, docs/04 §4.4 | **VERIFIED (client) / PARTIAL (server)** | Client requires `signingKeyV2` on X3DH v2. The server **doesn't** require: `signingKeyV2`/`signatureV2` is optional in the bundle upload scheme (`keys.ts:80-95`, "optional to keep legacy clients running"). So the server still accepts the classic bundle; resistance is on the client. |
| C6 | PQX3DH using X-Wing (ML-KEM-768 + X25519) | README | **VERIFIED** | `pq_box_seal_v2`/`x3dh_v2_*` in workers using `crypto_kem_xwing_*`; `docs/04 §4.4`. |
| C7 | Handshake authenticates the initiator (ML-DSA-65 signature) | docs/04 §4.4 | **VERIFIED** | The receiver verifies before deriving state; The client also compares `initiatorSigningKeyV2` with the peer bundle that KT has checked (`messagePipeline.ts:355-370`). |
| C8 | `pqSignature` on signed pre-key **not** verified in path v2 | docs/04 §4.4 | **VERIFIED (as per document)** | Explicitly stated as a decision; not a finding. |
| C9 | 8 KB padding per message | README, docs/04 §4.10 | **VERIFIED (code path)** | `PADDING_BLOCK_SIZE` is used before AEAD in `dr_ratchet_encrypt`/`group_ratchet_encrypt` (`crypto.worker.ts:1693-1700`, `1926-1929`). |
| C10 | Ratchet v2 is only used after the peer proves it can read (`ackV: 2`); kill switch does not turn off reading | README, docs/04 §4.5.1 | **PARTIAL (not runtime verified)** | Constants & negotiations exist (`spqrNegotiation.ts`, `SERVER_CAPABILITIES`); e2e `spqr.spec.ts` is not executed. |
| C11 | KT: proof verified in WASM before pinning; monitor fail-closed | README, docs/34 | **PARTIAL** | The server only passes the base64url protobuf (`routes/ktQuery.ts`), consistent with the "API does not parse proof" claim. The actual verification is in `packages/keytrans-wasm-v2` — **not** my audit (not the application TS). |
| C12 | One active device is enforced server-side per-opcode | docs/03 §3.3 | **PARTIAL → see F-05** | Checked at `handleUpstreamMessage` (`redisBridge.ts:180-200`) and AUTH; but `isActiveDeviceAllowed` **fail-open** when Redis crashes (`redisBridge.ts:159-161`). So the "enforced" claim has a gap when Redis is down. |
| C13 | CSRF double-submit per client via `x-nyx-installation-id` | docs/03 §3.3 | **VERIFIED** | `app.ts:300-330` (`getSessionIdentifier`), the client sends the same header (`api.ts:220-240`). `POST /api/keys` is **below** the CSRF layer. |
| C14 | Rate limit uses Lua atomic INCR+EXPIRE | AGENTS, docs/03 §3.5 | **VERIFIED** | `RATE_LIMIT_LUA` + `createCheckRateLimit`; `conversations.ts:104-112` uses the same pattern for the sandbox. |
| C15 | `trust proxy` tepat 2 hop | docs/03 §3.5 | **VERIFIED** | `app.ts:83`. |
| C16 | Messages are stored for a maximum of 14 days | README §4, docs/05 | **VERIFIED** | REST: `messages.ts:47,180-190`; WT: `realtimeHandlers.ts:330-340` with the same default TTL. |
| C17 | REST `POST /api/messages` is the send | fallback docs/05 §5.4 | **FALSE (drift)** | The client **never** POSTs to `/api/messages` — only GETs and DELETEs (`web/src/store/message.ts`). When offline, messages come in `offlineQueueDb` and are sent via transport on reconnect (`message.ts:1401-1620`). The REST route remains mounted and, because it never populates `deleteSecret`, cannot be unsend (F-03). |
| C18 | `.nyxvault` (plaintext) has been removed; only `.nyxbak` | README §Vault | **VERIFIED (no live references)** | No `.nyxvault` found in `web/src`; `backupFormat.ts`/`backupRestore.ts` is the active line. |
| C19 | Attachment: `secretstream`, key in E2EE message | docs/04 §4.9 | **VERIFIED** | `file_encrypt`/`file_decrypt` (`crypto.worker.ts:1032-1160`). |
| C20 | Upload only encrypted blobs, server-locked size in presign | docs/28, `uploads.ts` | **VERIFIED** | `fileType !== 'application/octet-stream'` → 400; `validateUploadSize` + `ContentLength` is signed (`uploads.ts:40-70`). Note: URL TTL is not restricted (F-06). |
| C21 | Metric does not contain identity | README, docs/10 §10.12 | **NOT TESTED** | `metrics.ts` claims to reject identity labels; I didn't read it in full. |
| C22 | "Signal Protocol SPQR" / `pqdr` | repo description (not in working tree) | **CANNOT VERIFY** | What's really there: Double Ratchet hybrid (PQ from KEM step) + optional SPQR braid v2. **Not** Signal's fully classic Double Ratchet (no classic X3DH), and `pqdr` is just a concept name in docs/04 §4.7 (burner). Wording README ("Double Ratchet with PQ forward secrecy from the KEM step" + "SPQR adds PCS") **accurate**; the wording "Signal Protocol" will be **over-state** if used without qualification. |
| C23 | Two relays (WT & WSS) use the same `SERVER_CAPABILITIES` | AGENTS, docs/04 §4.5.1 | **VERIFIED** | `shared` as source; `utils/transportCapability.ts` is used as a gateway; `realtimeHandlers.ts` is used by both lines (rate limit parity is shown in comments & code). |

## Concise

- Core privacy claims (C1–C4, C9, C13–C16, C19–C20) **verified** in code.
- Two claims that are **not** strictly true: **C17** (REST fallback) and **C12** (single-device when Redis fails). Both were found.
- PQ claim (C5) is correct on the client side but the server still accepts the v1 bundle — need to decide if that is a compatibility design or a loophole.
