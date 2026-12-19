# 29 — Comparative Analysis of NYX vs Signal (and what we can adopt)

> **Archive (2026-11-16; repo facts synced 2026-12-19).** This document is **not an active
> plan**. Almost all the content has been implemented, canceled as non-goal, or absorbed
> into the document live; item-by-item status is no longer maintained here. Single version policy
> and the delete phase is at `38`/`43`. Don't make implementation decisions
> from the table below without checking the code and live documents (`04`, `16`, `32`,
> `33`, `34`, `37`, `42`).

> **Status: ANALYSIS + IMPLEMENTATION STATUS.** Created 10-2026-10 by reading
> source NYX + source Signal; analysis last checked 2026-10-28, **repo facts
> (counts, topology, capabilities, open gaps) re-synced 2026-12-19 against HEAD
> `298dcc6d`** (v3.0.0). Since 2026-10-16 source Signal **vendored in this repo**
> (`vendor/signal/spqr`,
> `server/kt-query/vendor/github.com/signalapp/keytransparency`; verifier KT v2
> is the local fork `packages/keytrans-v2`, `NOTICE` §2), so reference
> "Signal has X" below can be checked without external checkout.
>
> Status claims in this document are verified from code/files, not from memory:
> reference list is at the end of each changing section. Which can't
> verified is marked explicitly.
>
> **Many items that used to be "gaps" have been completed** (full KT, SPQR, backup
> frames, capability negotiations, calls). A summary of the changes is in §1.1.

---

## 1. Executive summary

1. **NYX core crypto is on par or above Signal on several axes.** PQX3DH
   (X25519 + ML-KEM-768/X-Wing) mandatory, DR hybrid, **braid SPQR PQ (FS+PCS)
   is live** as a v2 path, sender-key v2 emulating `sender_keys.rs`
   libsignal, plus **token-first group membership**. Blind RSA credential
(RFC 9474) once existed but **removed 10-23-2026**; historical records exist
   in §4.3/§7.1. NYX does not need to feel defeated at the protocol layer.
2. **The "server trust" gap has shrunk drastically.** Key transparency
**already running on the production line**: log writer + WASM verifier + loop monitor + auditor mode 3 + gossip tree head;
ML-DSA-65 v2 logs are **the only logs** since 2026-10-28 (`docs/38`), and read it has been cutover to v2. Key verification
is now **not** pure TOFU: KT verdict join in blocking pins. The remainder of KT's work is operational/interop (§5.1).
3. **The big gap that remains is not crypto, but devices & ecosystems.**
   (a) **multi-device remains permanently non-goal** (one active device as
   security properties); (b) **web only client**, so push/background reliability
   on mobile cannot be guaranteed; (c) **no external crypto review yet**
   (`docs/36` is the package, not the result).
4. **NYX excels at identity privacy & data-at-rest.** No PII (Signal
   rooted in phone number), blind index Argon2id 64 MB client-side, search
   private **OPRF + PIR two servers (XOR) + OHTTP** (default off on repo, on on
   selfhost), DB dump hardening that other messengers don't have
   (sealed senderId/sessionId/device key, time bucketing, `identityTag` Redis,
   token-only membership), panic password, burner room, and cover traffic
   **not** sent Signal.
5. **Signal still excels in formal verification, ecosystem, and scale
engineering.** libsignal = Rust core multi-platform + formal verification (SPQR
with hax/F* and ProVerif), thousands of tests, external audits, native clients in
   all platforms. NYX: crypto in one TS worker (not split), 177 web test files,
   136 server test files, 60 Go top-level `Test` funcs (11 files), 33 Playwright
   specs, deterministic fuzz, cross-implementation DR oracle, lint **oxlint**
   blocking — but not yet formal verification in CI and no third-party audit.
   Remaining gaps also include multi-device (permanent non-goal), native/mobile
   clients, full-DB local encryption + FTS5, calls parity, KT upstream interop,
   and PIR/production-scale evidence.

### 1.1 What has changed since the 2026-10-10 analysis

| Items | 2026-10-10 | Now (2026-10-28) | Proof |
|---|---|---|---|
| Key transparency | not yet available | log v2 (the only one since `docs/38`) + ABI 2 verifier + monitor + auditor + gossip | `docs/32`, `docs/34`, `server/kt-query` |
| PQ ratchet (PCS) | DR hybrid (FS only) | braid SPQR v2 **live** side by side, selected via `ackV` | `docs/33` §33.10, `packages/spqr-wasm` |
| Backups | one JSON export | **`NYXB` v1**: framed, AEAD+AAD, BIP39→Argon2id 128 MB, streaming | `docs/31`, `web/src/lib/backupFormat.ts` |
| Negotiation capabilities | none | HELLO bidi (WT) + `handshake.auth.capabilities` (WSS) | `packages/shared/src/transport.ts` |
| Calls | signaling `to: userId`, fallback STUN Google | **relay token** (not userId), primary coturn, no third party STUN | `realtimeHandlers.ts`, `routes/keys.ts` |
| Blind RSA credentials | there, without gating | **removed** (PQ-only cutover) | `docs/26`, `docs/35` Phase 6 |
| Key verification | TOFU + localStorage | KT verdict + pin on keychain + **gate send** | `peerIdentityTrust.ts`, `docs/34` §34.6a |
| Search | exchange link / hash exactly | **OPRF + PIR + OHTTP** (gradual, default off) | `docs/35` Phase 4, `server/pir-sidecar` |
| Lint | ESLint doesn't work | **oxlint** the only linter, blocking on `error` | `AGENTS.md`, `.oxlintrc.json` |

---

## 2. Profile of both systems

| | **NYX** | **Signal** |
|---|---|---|
| Bentuk | Web-only (React 19 + Vite 8), monorepo pnpm (`web`, `server`, `marketing`, `packages/*`) | Native Android/iOS/Desktop (Electron) + server Java |
| Language | TypeScript in all apps; **Rust** (WebTransport sidecar, PIR sidecar), **Go** (`server/kt-query`), **WASM** (`spqr-wasm`, `keytrans-wasm(-v2)`) | Rust (libsignal, SPQR, extensions), Java (server, CDS, registration), TS (Desktop), Go (key transparency) |
| Servers | Express 5 + Prisma 7 + PostgreSQL + Redis (pub/sub); WireGuard mesh 5-host tier (`core`, `edge`, `kt`, `pir-a`, `pir-b-ops`) + optional `core-b` HA (`scripts/mesh/hosts.tsv`); pm2 for API/relay/sidecar + systemd for KT log/auditor, PIR, OHTTP relay | Java + FoundationDB/DynamoDB/ScyllaDB + Redis, gRPC, large fleet |
| Transport | WebTransport/QUIC (Rust sidecar) + **WSS socket.io fallback**, binary opcodes, capability negotiation on both paths | WebSocket/gRPC + REST protobuf |
| Core crypto | PQX3DH (X25519 + ML-KEM-768 X-Wing), DR hybrid, **braid SPQR**, sender key v2, burner PQ-DR, XChaCha20-Poly1305, BLAKE2b, Argon2id, Ed25519 + **ML-DSA-65** | X3DH/PQXDH, Double Ratchet, Sender Keys, **SPQR** (ML-KEM Braid), AES-GCM (RustCrypto), zkgroup (pairing/BBS) |
| Identity | No PII: `usernameHash` Argon2id 64 MB client-side + hybrid OPRF index + public `shareId` + recovery phrase (BIP39) + WebAuthn attestation | Telephone number (ACI/PNI) + optional username; PIN + Secure Value Recovery |
| Local storage | SQLite on OPFS — **sealed structure & sensitive content `ENC1:`**, two-layer order | SQLCipher (entire DB) + encrypted FTS5 |
| Key verification | **KT** (Merkle log, monitor, auditor, gossip) + pin + safety number manual + gate send when `mismatch` | Key transparency (Merkle log + monitor/auditor), no mandatory safety number |
| User search | hash identifier (Argon2id) → OPRF → PIR two servers (XOR) via OHTTP; without social graph | SGX/Icelake PSI over telephone number; username links |
| License | AGPL-3.0 | AGPL-3.0(-only) — including SPQR & key-transparency-server |

NYX scale (repo facts verified 2026-12-19 at HEAD `298dcc6d`): **2,053
commits**, 2 human contributors (+1 bot), v3.0.0, 3,073 tracked files, 177 web
test files, 136 server test files, 11 Go test files (60 top-level `Test` funcs),
33 Playwright specs, and Rust/WASM crates for transport, PIR, SPQR and KT v2
(plus vendor/tool crates). Executed test totals were not re-measured in this
sync. Signal: repo Signal-Desktop alone is v8.31.0-alpha with hundreds of
SQLCipher migrations (`Signal-Desktop/ts/sql/migrations/` to 990+ series) — that
number comes from reading 2026-10-10 and not verified.

---

## 3. Comparison table per domain

Verdict: **NYX+** = NYX is clearly better · **≈** = parity · **SIG+** = Signal is clearly better.

| # | Domains | NYX today | Signals | Verdict |
|---|---|---|---|---|
| 1 | Registration & identity | no PII, Argon2id blind index, PoW/Turnstile, WebAuthn attestation | telephone number via registration-service (SMS/voice, fraud analytics) | **NYX+** (privacy) / SIG+ (sybil resistance) |
| 2 | Key agreement PQ | PQX3DH X-Wing mandatory, reject classic downgrade | PQXDH + Kyber, optional PQ-per-capability | **≈** (NYX tighter) |
| 3 | Ratchet 1:1 | DR hybrid + **braid SPQR path v2** (FS+PCS), selected after peer ack (`ackV`) | DR + **SPQR** (ML-KEM Braid) — FS+PCS, formally verified | **≈** (crypto equivalent; formal verification & audit report still SIG+) |
| 4 | Group | sender key v2 + era rotation, pseudonym, separate metadata-key, signed envelope v5 (account-bound) | Sender Keys + zkgroup GroupSendEndorsement, go to QR/MLS | **≈** |
| 5 | Membership credentials | **token-first** (group/delivery token); blind RSA removed 2026-10-23 | zkgroup (pairing, redemption time, presentation context) | **≈** (NYX simpler, no unlinkability) |
| 6 | Key transparency | **any**: log writer, `kt-query` v2 (LevelDB owner), ABI verifier 2, loop monitor, mode 3 auditor, gossip; the only v2 log (`docs/38`) | key-transparency-server (Merkle log, VRF, monitor) + `keytrans` client | **≈** (equivalent feature; read cutover complete in code, interop remainder `kt-client`) |
| 7 | Verify user key | KT verdict + encrypted pin + gate send when `mismatch`; safety number manual available | auto + monitor, optional manual | **≈** (residual: visible fail-open `unavailable`/`unknown-subject`) |
| 8 | Contact discovery | hash identifier → OPRF → PIR behind OHTTP; without social graph; default is off in repo | SGX/Icelake PSI over telephone number; username links | **≈** (feature) / NYX+ (privacy against Intel, no PII) |
| 9 | Multi-device | **1 active device** (permanent non-goal, `docs/30` §30.6/§30.18) | device list, linked devices, provisioning, device-transfer, storage service | **SIG+** (selected not closed) |
| 10 | Backup/restore | **framed `NYXB` v1** format, AEAD+AAD, recovery phrase key, optional in R2 + streaming migration | strictly validated protobuf backup format + SVR/PIN + frame/padding/scramble | **≈** |
| 11 | At-rest server (dump) | sealed senderId/sessionId/device key, time bucketing, `identityTag` Redis, token-only membership, audit script | sealed sender in transit, DB column remains joined to account | **NYX+** |
| 12 | Sealed sender | 1:1 `senderId` sealed/NULL; The server knows the writer when writing | sealed sender + sender certificate + access-key/rate-limit token | **≈** (same goal, different mechanism) |
| 13 | Local storage | SQLite on OPFS; content + sealed structure columns, remaining plaintext = primary key & index bucket | SQLCipher full + encrypted FTS5 | **SIG+** (simpler: one DB key) |
| 14 | Media/attachments | R2 presigned + secretstream, deleteAt, size limit per tier | CDN + `media` crate (controlled thumbnail/transcode) | **≈** |
| 15 | Calls | WebRTC P2P; signaling via **relay token** (not userId); primary coturn → Cloudflare → STUN operator → 503 | RingRTC, call links, blinded signaling, SFU-less multi-party | **SIG+** (feature); NYX privacy mechanism is now equal direction |
| 16 | Push | VAPID, generic body, sealed per-device payload ≤3 KB | push without content + native NSE/notification extension | ≈ for web, **SIG+** for mobile |
| 17 | Anti-spam | PoW (client-mined, server-verified), Turnstile, attestation WebAuthn, per-ASN heuristics, sandbox/Verified tiers, atomic Lua rate limit | spam-filter ML, rate-limit challenge, registration fraud analytics | **≈** (different philosophy) |
| 18 | Panic/deniability | panic password + nuke wipe | none | **NYX+** |
| 19 | Burner/ephemeral | burner room (guest, PQ-DR, RAM-only) | none | **NYX+** |
| 20 | Cover traffic | chaff 1000 B/3 s (visibility-aware) + 8 KB padding + jittered dummy message, opt-in | none (Signal rejects this trade-off) | **NYX+** |
| 21 | Negotiation capabilities | **is** on both relays: `hello-v1`, `spqr-ratchet`, `pq-v2`, `receipt-batches-v1` (`STATUS.md`); Old clients (without registration) remain legacy | `DeviceCapability`, `ClientRelease`, schematized gRPC/protobuf | **≈** |
| 22 | Engineering guarantee | 177 web test files, 136 server test files, 60 Go top-level `Test` funcs + DR oracle tests, 33 Playwright specs; deterministic fuzz; non-libsodium DR oracle; 44 alert + drill rules; oxlint blocking; **without** formal method in CI / external audit | thousands of tests, hax/F*/ProVerif formal verification, fuzzing (libFuzzer), external audit, reproducible build | **SIG+** |
| 23 | Operability/self-host | 5-host WireGuard mesh (`core`, `edge`, `kt`, `pir-a`, `pir-b-ops`, optional `core-b` HA; `scripts/mesh/hosts.tsv`), pm2 + systemd — anyone can run | need FDB/Dynamo/Scylla — practically not self-hostable | **NYX+** |
| 24 | Product ecosystem | web + marketing + subscriptions | all platforms, stickers, call links, backup, donations | **SIG+** |
| 25 | Search privacy | OPRF+PIR+OHTTP; PIR snapshot refreshed via generation marker (≤3 minutes) | ContactDiscovery (SGX), without PIR | **NYX+** (query privacy) / SIG+ (latency si & scale) |

---

## 4. Where NYX is already good (don't change it for no reason)

**4.1 Identity without PII and blind index memory-hard.**
`usernameHash` calculated client-side with Argon2id 64 MB/3 iterations
(`docs/14` §14.1, `web/src/workers/crypto.worker.ts` op `hashUsername`).
The consequence: the server can't reverse, and **a DB dump can't either,
a dictionary attack is cheap** — different from Signal which puts a hash of the number
phone as search key (Signal closes this with enclave + key
transparency, not at the cost of memory). Since 2026-10-23 search identity
using **hybrid OPRF index** (`User.oprfIndex`) without breaking the legacy line,
and since 2026-10-25 private search OPRF→PIR→OHTTP is available (default is off).
This is NYX's most distinctive asset; new features should keep it going.

**4.2 At-rest hardening that Signal does not have.** `docs/28`
+ `server/src/utils/atRestSecrets.ts`, `senderIdentity.ts`, `redisIdentity.ts`,
`temporalBucket.ts`, `groupMetadataBlob.ts`, with auto checker
`server/src/utils/dumpAudit.ts` and `server/scripts/privacy-dump-audit.ts`.
The combination "seal identity value in DB + open on relay" is a Signal pattern
**does** apply (Signal hides senders in *transit*, not in columns).
Maintain it, and use it as a reference when adding new features.

**4.3 Blind RSA membership credential (26.8.1) — historical, removed 2026-10-23.**
> **Deleted at PQ-only cutover.** `groupCredentials.ts`, endpoint issuance/
> commit/revoke, op worker `credential_*`, and persist Dexie no longer exist.
> Groups use token-first; route `POST /api/groups/:id/credential/present` and
> the verifier module **deleted 2026-11-23** — this build never had one
> issuer/verifier, so the route is just fail-closed without an owner. Section below
> only old design notes and should not be used as a reference for implementation.

Formerly: suite `RSABSSA-SHA384-PSS-Randomized` (RFC 9474), private key issuer of
env (`GROUP_ISSUER_KEY_PKCS8`), fail-closed in production, DB save only
public materials. Compared to zkgroup Signal: smaller, more standard, but
**lack of binding** (see §7.1) — and therefore deleted, not fixed.

**4.4 Timing/covers & deniability.** Chaff 1000 B/3 s (`CHAFF = 0x00`, sidecar
ignore; background tab stops sending), 8 KB padding (`PADDING_BLOCK_SIZE = 8192` at `crypto.worker.ts`), cover T4 opt-in traffic (`docs/26` §26.10),
panic password, nuke wipe (local wipe always preceded `POST /api/auth/logout-all`). Signal consciously **doesn't** send covers traffic; in
the “hiding when” dimension, NYX is further along.

**4.5 Simple and self-hosted.** 5-host WireGuard mesh (optional `core-b` HA; `scripts/mesh/hosts.tsv`) + pm2 (+ systemd for KT/PIR/OHTTP/observability)
vs FDB/Dynamo/Scylla fleets. This isn't just cost-effective: it reduces the surface area
operations reduce the surface of leaks (and create audits by third parties
realistic).

---

## 5. The remaining gaps — and the ones that have been closed

This section used to list "gaps"; now divided into **status** and **remaining
work**. The “severity” numbers are retained for historical context.

### 5.1 Key transparency — **MAJOR GAPS HAVE BEEN CLOSED** (residual: interop & cutover)

**Previously (2026-10-10):** root of trust mapping `username → prekey bundle` was
servers; no one can prove that the fake bundle is directed.

**Now.** KT is running on a production line, not a plan:

| Section | Implementation |
|---|---|
| Log writer | `server/src/utils/keyTransparency.ts` — write update on register/rotation; disabled without `KT_V2_SERVER_URL`; v2 log only (ML-DSA-65) — path v1/`KT_SERVER_URL` removed 10-28-2026 (`docs/38`) |
| Presenter of evidence | `server/kt-query` (Go) — **sole owner** LevelDB (goleveldb `LOCK_EX`), `/search`, `/distinguished`, `/monitor`, `/config`, `/head`; 11 test files / 60 top-level `Test` funcs |
| Proxy API | `/api/keys/kt/*` passes protobuf base64url as is (server does not parse proof) |
| Verifier | `packages/keytrans-wasm-v2` (ABI 2) called from `web/src/lib/keyTransparencyV2.ts`; anchor `distinguished` pinned (`ktConfigPin.ts`); ABI verifier 1 removed (`docs/38`) |
| Pin integration | `ktBundleProof.ts` → `peerIdentityTrust.ts`: verdict `confirmed`/`mismatch`/`unverifiable`/`unavailable`/`unknown-subject`; only `mismatch` (which requires verified proof) blocks send |
| Monitors | `runKtMonitorOnce` **fail-closed** (state only written after `verifyMonitor` succeeds) + loop in `App.tsx` |
| Auditor | `server/kt-query/cmd/nyx-kt-auditor` (mode 3, `TreeSize`/`Audit`/`SetAuditorHead`) + the v2 variant |
| Gossip | `ktGossip.ts`: anchor `(treeSize, root)` in sealed payload (field `ktG`) → `split-view` when two clients see different roots for the same size |
| Client state | row `KvStore` SQLite `ktMonitoring:`/`ktGossip:`, sealed `ENC1:`, cleared on wipe |

**Honest limitations (still exist).**
`unavailable` (KT dead/network), `unverifiable` (stale anchor), and
`unknown-subject` (unknown peer username) **not** blocking — blocking
send because service outage will make NYX unusable; every verdict
noted in the pin row, and `ChatWindow` displays an information banner (audit F-09).
The peer's username comes from the peer's shared E2EE profile, so it's a peer without a profile
Can't *search* in the log.

**Remaining work** (`docs/34` §34.6): upstream `cmd/kt-client` interop, two side-by-side
auditor implementations, and a second independent auditor. The auditor already runs on
`pir-b-ops` separate from the log host `kt` (`scripts/mesh/hosts.tsv`). Cutover read to v2
**completed with code** (`docs/38`). capabilities `KT_LITE` is still declared client but
never advertised relay — leftover canceled phase A; don't turn it back on for no reason.

### 5.2 Multi-device — **MAINTAINER DECISION: not worked on (permanent non-goal)**

> **Update 2026-10-11, still valid.** This is not a loophole that will be closed: NYX
> select one active device per account as **security property** (without
> device list, no lock fan-out per device, no locked storage service
> account). The `MULTI_DEVICE` capability has been removed from
> `packages/shared/src/transport.ts` (and the comments there explain why).
> Official recovery path: recovery phrase and framed backup (`docs/31`).

**Current enforcement.** Sidecar enforces one WebTransport session per user
(`docs/14` §14.7) and `redisBridge.isActiveDeviceAllowed` reject device
second **no exceptions**: migration mode (`is_migrating:<tag>`, first
move vault via QR) deleted 2026-10-29. The analysis below is retained
as context for what Signal does — **not** backlog.

**Signal.** `DeviceController`, `ProvisioningController`, `device-transfer`
(libsignal), `DeviceCapability`, `DeviceKEMPreKeyPages` (server storage), device
list per account, and one `storage service` for settings/contacts sync.

**Capital that remains useful** (used by migration/linking paths): envelope **per-device**
(`pq_box_seal_v2` + `targetDeviceId`/`targetDeviceKey` in envelope sender-key
v2/v4), `SessionKey` per device, `contactStore` encrypted with derived key
identity, and QR flow (`auth:request_linking_qr`, `migration:start|chunk|ack`)
for transfer.

### 5.3 Backup/restore — **COMPLETE** (`NYXB` v1 format)

**Past (2026-10-10):** `exportDatabaseToJson`/`importDatabaseFromJson` — one
Large JSON, optionally encrypted, without validation.

**Now** (`docs/31`, `web/src/lib/backupFormat.ts` et al.):

- **framed**: each frame is padded to a fixed block (shape does not reveal quantity
message/contact), AEADed with AAD binding `(type, index, frame count)` →
  tamper/reorder/truncate failed hard;
- **key from recovery phrase** (BIP39) + salt header via Argon2id 128 MB —
  no backup keys on the server;
- **streaming** parser (not `JSON.parse` entire vault), plus
  `backupPayload`/`backupTransport`/`backupRestore` and bench;
- optionally uploaded encrypted to R2 (HMAC object key without userId, removed
  when the account is deleted).

The rest of the differences with Signal: no scheduled and no automatic backups
SVR/PIN; cross-device restore remains limited by the single-device option.

### 5.4 PQ ratchet: FS vs FS+PCS (SPQR) — **COMPLETE for v2 path**

**NYX.** v1 = DR hybrid (`KEMs`/`KEMr`/`savedCt`): PQ **forward secrecy**.
v2 = braid ML-KEM via **`packages/spqr-wasm`** (SPQR Signal crate vendored),
header `{v:2,b:[frames]}` (`web/src/lib/spqrWire.ts`), orkestrasi
`spqrSession.ts`, op worker `spqr_ratchet_*`, state braid ter-seal
`nyx_spqr_state_v1:*`, and **sent only after peer acks `ackV:2`**
(in-band proof in sealed payload). There's a two-client rollback test and a kill switch
`VITE_SPQR_FORCE_V1` (stopped *sending/advertising*, never stopped
reading). Details: `docs/33` §33.10.

**Signal.** `SparsePostQuantumRatchet` — ratchet ML-KEM **Braid**
(`src/v1/{chunked,unchunked}`) + erasure coding Reed–Solomon, symmetric chain
for FS, **and formal verification** (hax/F* panic-free, ProVerif FS/PCS).

**What's still different:** NYX uses the same SPQR code (vendored, without patch)
but **does not** bring the formal proof into CI, and does not test erasure-coding
vectors across implementations. The v1 format remains frozen; change is just passing by
parallel version path as above.

### 5.5 Local storage & encrypted search — **MOSTLY DONE**

**NYX.** SQLite on OPFS; sensitive columns **and** sealed structural columns.

> **[2026-12-11 — docs/44 J2]** `lastMessageAt` is removed from the server schema
> and from the local vault, so there is no activity clock left to bucket.
>
> **[2026-10-12 — WS-F]** `lastMessageAt` bucketed 15 minutes (bucket equals
> server), `seq`/`senderId`/`repliedToId`/`isViewOnce`/`isDeletedLocal`/`expiresAt`/
> `Conversation.isGroup`/`Message.reactions` sealed `ENC1:` in place, sequence
> two-layer message (`orderBucketMs` plaintext + `createdAtSealed`), pass search
> in-memory index when vault is open, `ContactRow.updatedAt`/
> `ProfileCacheRecord.updatedAt` is sealed during unlock migration.
>
> **[2026-10-16 — verify gate `docs/30` §30.10]** `sentAt` and
> `pqDrSessionsV2.lastActivity` once passed plaintext (ms precision) and **now**
> sealed; That invariant is now locked `storage/__tests__/schema.test.ts` (plus
> negative control). Intentional remainder plaintext: `id` (primary key), index bucket column
> (`orderBucketMs`, `Conversation.lastMessageAt`), and `offlineQueue.timestamp`
> (temporary send queue).

This means that an attacker holding a browser profile only sees **activity patterns
to bucket precision of 15 minutes** — not hours per message. The message content still cannot be
read.

**Signal:** SQLCipher encrypts the entire DB + FTS5 for searching.

The remaining real differences: SQLCipher hides **all** columns (including primary
key & number of rows) with one key; SQLite here hides the value but it doesn't
shape. FTS5-style full local search is not realistic in IndexedDB; NYX wears
in-memory index while the vault is open — a documented trade-off.

### 5.6 Capability negotiations & protocol evolution — **END**

NYX sends a list of capabilities on **both** transports (not just one transport
simply: clients on networks that block QUIC use WSS):

| Transport | Client → relay | Relay → client | Code |
|---|---|---|---|
| WebTransport (sidecar) | frame `HELLO` (opcode `0x0B`) in stream **bidi** | frame `HELLO` reply, capability slice | `server/transport-sidecar/src/protocol.rs` |
| WSS (socket.io) | `handshake.auth.capabilities` | event `capabilities`, capability intersection | `server/src/realtime/gateway.ts` + `utils/transportCapability.ts` |

Rule: client **old** no list = legacy(empty list); deformed form is not
disconnect; slice calculated client **and** server; name capability lives in
one place — `SERVER_CAPABILITIES` at `packages/shared/src/transport.ts`,
now `hello-v1`, `spqr-ratchet`, `pq-v2`. Removed `spqr-ratchet` from the list
it = deployment-level kill switch (`docs/33` §33.7). Measurable rollout passes
`nyx_wss_capability_total{capability}`.

**Reconnect generation (2026-11-26).** Every WebTransport experiment has
`generation`; `CONNECTED`/`DISCONNECTED`/`ERROR` takes it from worker to main
thread. The client ignores events with an old generation, so `closed` from
a connection that has been kicked or replaced does not trigger an instant retry/fallback
WSS. The worker uses the local handle `wt` after `await` and increases generation
when `CONNECT`/`DISCONNECT`, so old init should not attach reader/writer to
new connection. Do not delete this field without changing the mechanism.

### 5.7 Calls — **COMPLETE** (3rd party STUN lost, signaling token)

Signaling is **no longer** routed to `userId`: `handleWebRtcRelay`
(`server/src/network/realtimeHandlers.ts`) forward via **token relay**
(`relayCallSignal`, `docs/30` §30.9 WS-E(2)); unknown token = drop
fail-closed + counts as a security block; forwarded envelope loads
sender token, so the relay/log/pub-sub path never sees the pair
userId→userId. The same logic is used by both relays (WT and WSS).

ICE (`GET /api/keys/turn`, `server/src/routes/keys.ts`) sequence: **coturn own**
(time-limited HMAC credentials, username = `identityTag`, not userId) → Cloudflare
TURN → **operator STUN** (`ICE_STUN_URLS`) → `503 TURN_NOT_CONFIGURED`. **There
is no** `stun.l.google.com` anywhere; a TURN failure becomes a visible error, not a
silent fallback to a third party. Gate E2E: `web/e2e/call.spec.ts` proves two
peers `iceTransportPolicy:'relay'` connected with the pair `relay`↔`relay` against
the real coturn (CI `e2e-chrome` installing coturn).

Rest of the differences: RingRTC, call links, blinded signaling, multi-party without SFU.

### 5.8 Anti-abuse & engineering

- **Abuse.** Model NYX: PoW client-mined + Turnstile + attestation WebAuthn
  (tier `hardware` → `isVerified`) + tier sandbox/Verified + **per-ASN** heuristics
(`server/src/utils/asnLookup.ts`, local prefix table, threshold 100/hour/ASN and
  25/10 minute sybil burst that demands attestation instead of blocking) +
  rate limit Lua atomik. Signal: spam-filter ML + fraud analytics
telephone number based. The philosophy is different; NYX cannot use numbers
  phone without throwing away the principle.
- **Static analysis.** **oxlint only linter** since 2026-10-15: ESLint
totally removed (3 config + 20 devDependency), `pnpm run lint` = `oxlint src`
(plus `e2e`/`scripts` in web, `tests`/`scripts` in server) per package, job CI `lint` **blocking** for rule `error` and category
`correctness`; since 2026-12-11 `no-unused-vars` is `error` too and the run
ends with 0 warnings (web and server). Details: §7.4.
- **Source-text based test.** `groupCredentials.test.ts` is gone along with it
  its features. The "assert regex over source" pattern still exists in some places
  (`usernameBlindIndex.test.ts`, `deployWorkflow.test.ts`, `lintGate.test.ts`),
but those regarding **behavior** have been moved (audit D6:
  `gatewayParity`/`redisIdentity` test real Redis register & write table,
  not text). The remainder of the source scan is explicitly commented.

---

## 6. Advantages & disadvantages, side by side

### NYX is better than Signal on
1. **No PII** — Signal remains rooted in phone numbers.
2. **Blind index memory-hard** (Argon2id 64 MB) + search **OPRF→PIR→OHTTP**
vs SGX hash + enclave (adds trust to CPU vendors & supply chain).
3. **Measurable at-rest DB hardening** & has an automatic audit script.
4. **Deniability & ephemerality**: panic password, nuke wipe, burner room.
5. **Cover traffic + chaff** — Signal rejects this trade-off.
6. **Operability**: one VPS, pm2/systemd, local Prometheus/Grafana/Alertmanager.
7. **Simple token-first** group membership (no pairing/BBS+).
8. **Signaling call does not carry account identity** (relay token) — Signal uses
   another mechanism (blinded signaling) for a similar purpose.

### Signal is better than NYX on
1. **Formal verification** (SPQR: hax/F*, ProVerif) and **external audit**;
   NYX uses the same SPQR crate but does not bring formal proof of it to CI,
   and `docs/36` (external crypto review) have not been executed.
2. **Multi-device** complete — selected **not** covered by NYX.
3. **Native ecosystem/client** (iOS/Android push reliability on the web cannot be
   guaranteed).
4. **Schema-defined scale & format** (protobuf/gRPC) vs binary opcode + monolithic TS.
5. **Contact discovery SGX** with proven latency & scale (PIR NYX
   default is off, superlinear setup).
6. **Full-DB encryption locally** (SQLCipher) + FTS5.
7. **Calls**: RingRTC, call links, multi-party without SFU.
8. **Operasi fleet**: independent multi-auditor KT, storage service, dsb.

---

## 7. Concrete findings during cross-read audit (status)

### 7.1 `POST /api/conversations/credential-issuance` does not verify membership — **HIGH, historical: removed 2026-10-23**

> **Resolved by deletion.** Endpoint, blind RSA, op worker `credential_*`, and
> persist Dexie removed on PQ-only cutover. These findings are kept as a record
> audit: **do not revive credentials without** (1) membership gate
> (hash group/delivery token), (2) binding `conversationId` in the message
> signed, (3) serial link↔issuance in commit, (4) nonce/purpose/expiry
> so it's not bearer free, and (5) test **behavior** (not the source regex).

Historical context: body `{ conversationId, blindedMsg }` is only limited to `req.user`
+ Redis quota `cred:issue:…` (3/day), no token/membership check; commit only
upsert row; `verifyPresentation` checks issuer signature, registered serial,
and `conversationId` row == claims. Anyone who is authenticated and knows the UUID
the conversation can issue credentials for that group. Exploitability is limited
confidentiality `conversationId` **and** Opaque Mailbox (`docs/03` §3.7.1) —
The impact is leaking the conversation list + metadata, not the message content. Routes
the presentation now remains mounted but fail-closed (`docs/16` §16.5.1).

### 7.2 Verify keys in localStorage — **MEDIUM, COMPLETE**

The old verification state is stored in localStorage without a signature. Now:
`peerIdentityTrust.ts` stores the pin **encrypted in the keychain** (`ENC1:`),
brings `ktVerifiedAt`/`ktKeyVersion`/`ktLastVerdict`, and key change
becomes **gate send** (`hasPendingPeerIdentityChange`) to the user
confirm; old pins are not overwritten. Proof: `peerIdentityTrust.test.ts`
(15 tests), `docs/34` §34.6a.

### 7.3 Local structure metadata is still plaintext — **MEDIUM, COMPLETE**

See §5.5. All four columns are closed (`localAtRest.ts`, `localOrderKey.ts`), then
`sentAt`/`pqDrSessionsV2.lastActivity` following. Rest of the plaintext: primary key, index bucket column, `offlineQueue.timestamp`.

### 7.4 ESLint not running at all — **MEDIUM, COMPLETE 2026-10-15**

**Status: COMPLETE — oxlint becomes the only linter.** ESLint never could
run in this repo (`typescript-eslint` rejects TypeScript 7), so it goes
not "fix ESLint" but rather replace it: `pnpm run lint` running
`oxlint src` (plus `e2e`/`scripts` in web, `tests`/`scripts` in server) in each
package with a single configuration `.oxlintrc.json`, job CI
`lint` **blocking** for rule `error` and category `correctness` (0 findings);
since 2026-12-11 `no-unused-vars` is `error` too (0 findings, tests and e2e
included).

On 2026-10-15 the remaining ESLints were completely removed: third `eslint.config.js`, 20
devDependency, and all the old `eslint-disable` directives. One directive
`no-control-regex` in `server/src/utils/logger.ts` **actually used** and
moved to `oxlint-disable-next-line` syntax; Another 4 directives proved dead
(`--report-unused-disable-directives`).

### 7.5 Inter-spec E2E helper duplication — **LOW, COMPLETE 2026-10-12**

The helper is extracted to `web/e2e/helpers/registration.ts`: onboarding chain
(`registerUser`, `registerUserViaBiometric`), WebTransport probes, and flows
"search for peers → open chat → send → peer receive". Improved onboarding flow now
just one file.

### 7.6 Stale PIR snapshots cause new users not to be found — **MEDIUM, COMPLETE 2026-10-28**

When `VITE_PIR_ENABLED=1`, the client **doesn't** have a fallback (`userSearch.ts`
returns `[]` on miss), while the snapshot only builds cron 04:15 —
so new registrants (and changed profiles/verifications/devices) are not visible
up to ~24 hours. Fix: Redis generation marker (`server/src/pir/dirty.ts`,
`pir:snapshot:gen`/`pir:snapshot:built`) on all write paths
(register/login/profile/verify/onboarding/lock/device/delete account) + tick
3 minute rebuild that only runs when generation goes up, shares job lock with
daily rebuild. Test: `pirSnapshotJob.test.ts` (9 tests, including "current change
rebuild not missing" and "Redis dead = skip, not blind rebuild").

---

## 8. Proposed roadmap (in order of ROI, not in order of magnitude)

### 8.1 Quick wins — status

| # | Item | Status |
|---|---|---|
| 1 | Gate + binding credentials (§7.1) | **Not applicable** — feature removed 10-23-2026; do not turn it on without the 5 conditions in §7.1 |
| 2 | Verification state to keychain + hard gate | **Done** (`peerIdentityTrust.ts`) |
| 3 | Remove third party STUN fallback | **Done** (coturn → Cloudflare → `ICE_STUN_URLS` → 503) |
| 4 | Bucket/`ENC1:` local metadata | **Done** (includes `sentAt`, `lastActivity`) |
| 5 | Turn on lint | **Done** (oxlint blocking) |
| 6 | Cross-implementation test vector | **Partial** — primitive KAT + non-libsodium DR oracle (`tools/dr-oracle`, job CI `dr-oracle`); **residual**: sender-key chain/skipped key/`SessionRecord` internal |
| 7 | Negotiation capabilities | **Done** (two transports) |

### 8.2 Still open (re-synced 2026-12-19)

| # | Item | Why / target |
|---|---|---|
| 1 | **External crypto review** (`docs/36`) | Packet prepared; review not yet conducted. No third-party audit report in repo (`docs/audit/` is empty) |
| 2 | **Formal proof of SPQR** (`hax/F*`, ProVerif) in CI or collateral document | Proofs are vendored at `vendor/signal/spqr/proofs/`, but no workflow in `.github/workflows/` executes them |
| 3 | **KT: interop `cmd/kt-client`** | v2 read cutover completed in code (`KT_QUERY_URL` → v2, `docs/38`); upstream interop remains |
| 4 | **KT: second independent auditor side by side** | Auditor already runs on `pir-b-ops`, separate from log host `kt` (`scripts/mesh/hosts.tsv`); still one independent implementation |
| 5 | **PIR scale**: sharding, latency, setup | Sharded `xor-pir-v1` (`docs/42`); `PIR_ENABLED` defaults off and needs ≥2 servers (`server/src/pir/config.ts`); production-scale latency evidence missing |
| 6 | **Measure ASN/NAT false-positives** | Per-ASN heuristics already exist, field figures not yet |
| 7 | **Full-DB local encryption + FTS5** | Current SQLite on OPFS seals sensitive columns (`ENC1:`) and searches in-memory; SQLCipher-style full-DB encryption and FTS5 are not implemented |
| 8 | **Native mobile client** (push/background iOS/Android) | Web-only PWA; without native clients notification reliability cannot be guaranteed |
| 9 | **Calls parity** | WebRTC + relay token + coturn done (§5.7); RingRTC, call links, blinded signaling not implemented. SFU multi-party stays non-goal (§8.3) |
| 10 | **Protocol/schema ecosystem** | Custom binary opcodes + TS monolith vs protobuf/gRPC; no third-party client ecosystem |
| 11 | **Production-scale evidence** | No new load/benchmark measurements against the current topology; PIR figures in `docs/35` §35.11 are from Celeron N2940 |
| 12 | **Scheduled/automatic backup** | `NYXB` v1 is manual via recovery phrase; no automatic/SVR/PIN backup service |
| 13 | **MLS as PQ suite matures** | Already noted in `docs/26` §26.8.2; not a job 2026 |

### 8.3 Non-goal (do not propose again)

Multi-device (`docs/30` §30.6/§30.18), onion routing/mixnet, SFU multi-party,
ZKGroup full/pairing (blind RSA has been removed — there is no "enough version" that is
left to turn on without a new design), and solving `crypto.worker.ts`
(maintainer rule: repair in place).

---

## 9. Maintain non-goals

As per `docs/26` §26.3 / `docs/27` §27.8, this analysis does not change it: onion
routing/mixnet, MLS before PQ suite RFC, multi-party SFU, and full pairing.
**Correction to previous version of this document:** claims "blind-RSA version already
sufficient and more standard" **deprecated** — RSA blind removed 2026-10-23
and groups use token-first. The truth now: there is no implementation
anonymous credentials in the repo; bringing it to life means a new design + security gate
§7.1.

---

## 10. Limitations of this analysis

- **Repo-fact sync 2026-12-19 at HEAD `298dcc6d`**, from code/files, not runtime
  experiments: 177 web test files, 136 server test files, 11 Go test files / 60
  top-level `Test` funcs, 33 Playwright specs. Executed test totals were not
  re-measured in this sync, and there are no new load tests/benchmarks. Earlier
  measured totals (2026-10-28: web 128 files; server 86 files / 693 tests; Go 147
  tests; Playwright 14 specs) are historical only.
- **E2E is not run in this sync.** CI runs `e2e`/`e2e-chrome` (including real coturn
  and WebTransport sidecar), and `web/e2e/call.spec.ts` has been proven to be
  relay↔relay; this sync only reads spec + code.
- **The claim "Signal has X"** refers to the existence of a module/code (can now be checked
  in `vendor/signal/*`), does not mean the feature is active on all clients. Version number
  Signal-Desktop in §2 is from read 2026-10-10 and is not verified
  again.
- **No formal license review.** AGPL-3.0(-only) vendored Signal repo;
  code adoption *may* be legal but still requires maintainer decisions (attribution,
  NOTICE, "or-later" vs "only" compatibility). `scripts/check-vendor.sh`
keep pin + NOTICE, not license.
- **No new performance benchmarks.** CPU/RAM based recommendations (KT, SPQR,
  PIR) have not been remeasured against the current 5-host mesh topology; existing
  PIR numbers come from `bench:pir` on Celeron N2940 (`docs/35` §35.11).
