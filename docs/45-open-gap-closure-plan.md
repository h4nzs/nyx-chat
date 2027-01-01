# 45 — Open Gap Closure Plan (post Signal audit)

Status: **active** (2026-12-19; Phases 1–7 verified 2026-12-21; Phase 8 implemented and the 8H decision gate closed as a non-goal 2026-12-25; crypto policy tiers agreed 2026-12-21). Replaces `docs/27`, `docs/29`, `docs/30`,
`docs/35`, and `docs/43`. Those documents were deleted because their plans are
implemented, cancelled as non-goal, or absorbed here. The surviving policy is
`docs/38` (one version, no legacy readers); this document owns the
single-version postulates (§45.1), the standing decisions (§45.2), and every
still-open item (§45.3, §45.4).

Repo facts below were verified against the working tree on 2026-12-21
(`HEAD` `f5ff237b`; the phase work landed in `7e8e065a`). A claim that is not
verified is marked as such.

---

## 45.1 Single-version postulates

1. **One version.** One local data version, one protocol format version, one
   at-rest format. No legacy readers, no dual writers, no migration.
2. **Infra is not limited.** Host count and service separation follow security
   needs, not a former 1 core / 8 GB VPS.
3. **Classical-only is not maintained on Tier A.** Core crypto stays hybrid or
   pure PQ. Tier B privacy/anti-abuse credentials may use a standard classical
   primitive only through a time-limited exception (§45.2.1). Classical-only
   remainders are replaced, not kept.
4. **"Frozen" is no excuse.** What is preserved are properties, not bytes: no
   plaintext on the server, no identity on transport, uniform padding,
   fail-closed verification.
5. **Old local data may be lost.** Pre-launch has no users to migrate.
6. **Tests lock invariants, not coincidences.** Removed behaviour is rewritten
   to a new invariant, never weakened or deleted without replacement.
7. **Completed plan documents are deleted**, not kept as tombstones. Old
   references resolve through the map in §45.7.

## 45.2 Standing decisions

### 45.2.1 Crypto policy: PQ-first with narrow Tier B exceptions

Agreed 2026-12-21; replaces the blanket no-new-classical rule.

**Tier A — core: PQ or hybrid only.** Message encryption, identity, key
exchange, ratchet, KT signatures, and at-rest keys. X-Wing KEM (X25519 +
ML-KEM-768), ML-DSA-65 signatures, SPQR braid ratchet, ML-DSA-65 KT. X25519
appears only inside X-Wing. OHTTP is dual-suite (X-Wing via
`Accept: application/ohttp-keys+xwing`, P-256 kept for the legacy collection
until clients do X-Wing). No classical-only primitive on Tier A; the
`check-pq-only` gate stays and rejects unlisted classical-only symbols.

**Tier B — privacy/anti-abuse credentials: exception only.** A classical
primitive is allowed only when all of these hold:

- no standardized and deployed PQ construction exists for that primitive, and
  no simpler design avoids it;
- the exception states the concrete impact if quantum breaks it (for example
  quota/token forgery or spam; never message confidentiality or long-term
  identity);
- keys are separate from Tier A, short-lived, and rotatable;
- no silent downgrade: a separate version or flag selects the classical
  suite, it can be disabled, and the existing path is not weakened;
- the surface is marked "not quantum-safe" in docs/status/UI;
- the gate allowlist names the exact file and symbol with `rationale`,
  `owner`, `reviewBy` (ISO date), `threatModel`, and `removalGate`; an expired
  entry fails CI.

As of 2026-12-21 the Tier B allowlist is empty; no classical privacy
credential is approved yet. Work item 8I updates the gate and manifest to this
schema; Privacy Pass is the first candidate (8F). The KT SHA-256 index (no VRF,
G3) stays as the current Tier A choice; a classical VRF is outside this Tier B
scope and needs its own written decision. Tier B transport/platform
dependencies outside Tier A (TLS/QUIC, WebRTC DTLS-SRTP, WebAuthn, VAPID,
WebTransport certificate) remain classical/hybrid at their existing boundary.

### 45.2.2 Crypto audit state

Blind RSA removed and replaced (random token + commit). Classic device identity
removed: one device identity is X-Wing + ML-DSA-65 only. `check-pq-only` scans
with an exact file+symbol allowlist (no baseline `--write`); no Tier A
classical-only symbol is present, and the Tier B allowlist is also empty.

### 45.2.3 Topology and co-location

The canonical topology is `docs/10` §10.1 and §10.1.1 (tier 5-host plus
`core-b` and `auditor-java`, WireGuard `10.44.0.0/24`). Rules that still bind every placement:
class I (identity + ciphertext) only on `core`/`core-b`; OHTTP relay never on
`core`; PIR A and PIR B on different hosts; KT auditor never on the KT log
host and the two auditors (Go on `pir-b-ops`, Java on `auditor-java`) are on
separate hosts; single process owns the KT LevelDB; metrics exporters loopback-only and
event-only; all inter-host links over WireGuard; no DB/API host runs the public
UDP parser. Tiers: 4-host (saving, documented compromises), 5-host + `core-b` +
`auditor-java` (recommended), 8–9-host (maximum isolation). Unmet limits from the old plan
stay open in §45.3.

### 45.2.3.1 Sim must mirror prod

Every change that adds a host or changes the production/deployment topology
(`scripts/mesh/hosts.tsv`, `scripts/mesh/links.tsv`, `docs/10` §10.1, service
placement, ports, or HA roles) MUST update the local simulation in the same
commit: `docker-compose.yml` (including `nyx.host` labels), `deploy/sim/`
configs and `.env`/compose wiring, `scripts/sim/up.sh`, and
`scripts/sim/smoke.sh`. The sim must run the complete topology with every
service active so integration tests can exercise it as a whole. A topology
change without matching sim update and smoke assertion is not done. Verified
by `bash scripts/sim/smoke.sh`.

### 45.2.4 Other decisions that remain

- **Transport:** WebTransport is mainline, WSS is the fallback; Safari 26.4
  made WT Baseline. `SERVER_CAPABILITIES` is the single negotiation source.
- **MLS:** postponed until a PQ ciphersuite is standardized; SPQR stays.
- **PIR:** keep XOR-PIR two servers; SimplePIR/ZipPIR are not benchmarked
  because no implementation exists in the repo.
- **OHTTP HPKE:** hybrid X-Wing is implemented as a second collection; P-256
  stays the fallback. Do not remove the hybrid slot without a client pin-reset
  plan.
- **Local storage:** SQLite via `@aztec-labs/sqlite3mc-wasm` on OPFS, full-DB
  ChaCha20 encryption (key sealed `ENC1:` in `dbKey.ts`), one schema (v2), no
  Dexie. **Correction:** the old Signal parity note that local DB was not
  full-DB encrypted is stale. Message search uses the `messages_fts` FTS5
  `trigram` virtual table inside that encrypted database (§45.4 Phase 4).
- **Backups:** framed `NYXB` v1, manual via recovery phrase; no scheduled or
  hosted backup/SVR/TEE. Since Phase 4 the archive also carries OPFS attachments
  and their sealed media keys (§31.6e). A local in-app reminder (14 days since
  the last export, dismissed once per day) points to Settings → Data.
- **Gap decisions (2026-12-25):** 8H metadata-private delivery stays a non-goal
  (recipient handles, relay IP and coarse timing residuals stay documented).
  Native mobile apps stay deferred: the PWA is the mobile client, with
  `pushsubscriptionchange` resubscription and open-app push repair added first.
  Calls parity and the protobuf/gRPC protocol ecosystem remain non-goals.
- **Privacy defaults:** OHTTP, PIR, OPRF, KT read/write, VAPID push, the client
  version gate, the abuse guard and `PP_SYNC_REQUIRED` are ON by default. Boot
  fails when required OHTTP/PIR/KT/VAPID config is missing; explicit `0`/`off`
  is a test-only kill switch and the production guard rejects it.

### 45.2.5 Properties that remain locked

Sealing at-rest (`ENC1:`, `ENC2:<keyId>:<payload>` with AAD), 8 KB traffic
padding, encrypted `.nyxbak`, `SERVER_CAPABILITIES` as the one negotiation
source, KT monitor fail-closed, LevelDB single writer, loopback event-only
metrics.

## 45.3 Verified status of retired plan items

### 45.3.1 Done (no action)

KT v2 log/verifier/monitor/auditor/gossip; SPQR v2 wire; `NYXB` v1 backups;
calls relay-token signaling and own coturn; capability negotiation on both
transports; SQLite-WASM replacing Dexie; single at-rest format; blind-RSA
replacement; OHTTP hybrid X-Wing; PQ-only device identity; metadata audit T1–T7
and timestamp bucketing; tenant/B2B removal; deploy over SSH keys; env template
sync; receipt batches; paged prekeys; view-once in Redis; report TTL; deleted
account tombstones; monotonic profile version; push challenge; `GroupState`
split; `lastMessageAt` removed; conversation-token auth for send/read/receipts;
presence without account socket; dump-replay drill.

### 45.3.2 Still open from the retired plans

| # | Item | Verified state (2026-12-19) | Live source |
|---|---|---|---|
| 1 | External crypto review | `docs/36` refreshed 2026-12-20 (narrowed scope after Phases 1–6); `docs/audit/README.md` tracker created, findings table empty; packet not sent, no reviewer engaged | `docs/36`, `docs/audit/README.md` |
| 2 | SPQR proofs in CI | Done in Phase 5: `.github/workflows/proofs.yml` runs weekly and on demand ProVerif, hax-extracted ProVerif, and F* on x86_64 + arm64 GF16 | `.github/workflows/proofs.yml`, §45.4 |
| 3 | KT interop `cmd/kt-client` | Ported to v2 as `server/kt-query/cmd/nyx-kt-client-v2` + `clientv2/`; fixture `search-upstream-client` verified by WASM (`keyTransparencyV2.test.ts`); production use of the upstream v1 binary remains impossible (v1 gRPC/VRF) | `docs/34` §34.6 |
| 4 | Second independent KT auditor | Java fork `server/kt-auditor-java-v2` on separate host `auditor-java` (`10.44.0.7`) + Go port on `pir-b-ops`; client supports/requires `auditorKeys` heads; sim verifies both accepted and Java loopback `/metrics`. Production host install remains manual; Java exposes the Go auditor metric names on `:9469` | §45.4, `docs/34` §34.8 |
| 5 | PIR at scale | Code and sharding exist; on by default since 2026-12-25 (explicit `0` test-only); no current production-scale figures | `docs/42`, §45.4 |
| 6 | ASN/NAT false positives | Heuristics exist; no field data (blocked pre-launch: no live traffic). Shadow-mode procedure + PromQL baseline queries documented in `docs/10` §10.16; 14-day shadow baseline required before `on` | `docs/10` §10.16, `docs/41` §41.9 |
| 7 | Native mobile client | Decision 2026-12-25: PWA first. Push `pushsubscriptionchange` resubscription and open-app repair added; native apps deferred until device validation | §45.2.4, §45.6 |
| 8 | Calls parity | Decision 2026-12-25: remains non-goal; WebRTC + relay token + coturn only, no RingRTC, call links, multi-party SFU or blinded signaling | §45.6 |
| 9 | Protocol/ecosystem | Decision 2026-12-25: remains custom binary opcodes + TS client; no protobuf/gRPC rewrite or third-party clients | §45.6 |
| 10 | Production-scale evidence | Fresh local 2026-12-20 PIR/OHTTP latency numbers published (`docs/41` §41.9, `docs/42`); k6 1×/5× and 5-host topology not rerun (no separate load generator; local host saturated). 5× load test failed by host saturation, not auth; existing numbers remain in `docs/44` §44.16.7 | `docs/41` §41.9, `docs/42`, `docs/44` §44.16.7 |
| 11 | Scheduled/automatic backup | Decision 2026-12-25: manual `.nyxbak` plus an in-app reminder after 14 days; scheduled/hosted backup stays non-goal | §45.2.4, §45.6 |
| 12 | MLS | Postponed until PQ ciphersuite | `docs/26` §26.8.2 |
| 13 | Features active in code but off by default | Resolved 2026-12-25: OHTTP/PIR/OPRF, KT, VAPID, client-version gate, abuse guard and `PP_SYNC_REQUIRED` default ON; missing required config fails boot and production rejects explicit off. Group jitter was retired with its route | `docs/10` §10.18–§10.19, §45.4 |

### 45.3.3 Infrastructure limits still open (from the old topology plan)

- WSS gateway is a separate process on `core`; a separate physical relay host
  is not tested (needs Redis over WireGuard).
- Redis between hosts is plaintext inside WireGuard (Rust client has no TLS);
  firewall + `requirepass` are the guard.
- KT HTTP/gRPC and PIR HTTP are plaintext inside WireGuard;
  `PIR_ALLOW_INSECURE_HTTP=1` is coarse (allows any host).
- Multi-host metrics need the per-host Prometheus agent (remote-write).
- Non-loopback `OHTTP_GATEWAY_TARGET` requires `OHTTP_GATEWAY_TRUSTED_HOSTS`.

## 45.4 Verified gaps versus Signal

Each finding was checked in the working tree. Legal boundary: vendoring or
forking AGPL-3.0-only Signal code is allowed if copyright, NOTICE, modification
notes and Corresponding Source are kept; Signal audits and proofs do not
transfer to NYX integration code (see `NOTICE`).

| ID | Priority | Finding (evidence) | Fix in this plan |
|---|---|---|---|
| G1 | P0 | **OHTTP did not cover message send/read/receipts.** Implemented in Phase 1: the allowlist now covers the token-scoped message/receipt/ack/view-once/metadata/presence routes and every `conversationFetch` call site passes `viaOhttp: true` (guarded by a unit test); gateway-down E2E is in `ohttp.spec.ts`. Residual: the JWT-authenticated socket/WebTransport remains account-bound for calls and key sync (G11); presence/typing use token-scoped REST in the allowlist. Latency re-measured locally 2026-12-23 against the sim stack (30 iterations): mean added round trip 88.1 ms (GET prekey +106.4 ms, groups/sync +69.8 ms; loopback/shared-host baseline, not WAN). | Phase 1 (implemented; local latency measured); socket residual in Phase 8 |
| G2 | P0 | **Video and documents were uploaded raw.** Implemented in Phase 2: `mediaSanitizer.ts` uses the vendored `mp4san`/`webpsan` WASM module for MP4/WebP and strips PDF/OOXML/ODF metadata; `fileUtils.ts` strips bidi/control characters from display filenames. Legacy Office/RTF documents are rejected rather than uploaded raw. Residual: the PDF (regex) and OOXML/ODF (ZIP rewriter) sanitizers are hand-written JavaScript parsers, not Signal-grade; dedicated fuzz targets (`sanitizePdfDocument`, `sanitizeZipDocument`) and hostile-structure tests were added, and external review is still required. | Phase 2 (done; custom parsers unreviewed) |
| G3 | P0 | **KT v2 has no VRF.** `packages/keytrans-v2/src/index.rs` derives the index as `SHA-256("nyx-kt-v2-index" || search_key)`. That is an intentional PQ-only trade-off; the residual is now stated in `docs/32` and `docs/34` §34.8 (a party holding `search_key` can compute log indexes and watch entries without the log service). Phase 3 added: explicit fail-open policy next to `checkLog` (verdicts `unavailable`, `unverifiable`, `unknown-subject` are recorded on the pin and remain non-blocking; only `mismatch` blocks), verifier tests for two auditors / missing head / stale (>7 days) head, optional second auditor key in `nyx-kt-v2-init` (`-add-second-auditor` for existing configs), and a written decision not to add PIR/OPRF lookup now (docs/34 §34.8). Follow-up (2026-12-20): forked upstream Java auditor `server/kt-auditor-java-v2` (ML-DSA-65 v2, own protobuf state) on separate host `auditor-java` (`10.44.0.7`, ops unit + env template); ported upstream `cmd/kt-client` to v2 (`nyx-kt-client-v2`) with WASM fixture `search-upstream-client`; sim stack now has seven hosts and `smoke.sh` verifies both distinct auditors' heads are accepted. Residual: production install of the Java unit is manual (not shipped by `deploy.yml`); its loopback `/metrics` matches the Go auditor metrics, and the auditor-java agent scrape file is installed manually. | Phase 3 (done in code + sim; production host install manual) |
| G4 | P1 | **SPQR proofs are not run in CI.** Fixed in Phase 5 (2026-12-20): `.github/workflows/proofs.yml` runs weekly + `workflow_dispatch` ProVerif 2.05 on the handwritten models, hax 0.5.0 extracted ProVerif with `PROVERIF_LIBS`, and F* v2026.03.24 type-checking (x86_64 + arm64 GF16), pinned to upstream action/tool versions; `vendor/signal/spqr/hax.py` is now vendored and listed in `scripts/vendor-signal.sh`/`NOTICE`. Proofs cover the crate, not NYX integration. First dispatched run (2026-12-21) passed the ProVerif models job and failed the hax jobs because vendored `hax.py` is mode `100644` (`./hax.py: Permission denied`, exit 126); workflow now invokes `python3 hax.py` (guard test `server/tests/proofsWorkflow.test.ts`). | Phase 5 (done; green rerun after push pending) |
| G5 | P1 | **Local search is in-memory and capped.** Fixed in Phase 4 (2026-12-20): schema v2 adds `messages_fts` (FTS5 `trigram` tokenizer, shadow tables in `main`) inside the encrypted SQLite database; `store/messageSearch.ts` syncs changed decrypted rows by fingerprint into FTS and queries it, with no 20,000-message default cap. Built-in `trigram` replaces the Signal tokenizer port (Unicode/case-fold/CJK substring parity with the old substring search). `searchIndex.ts` remains only as a parity/bench reference with no default cap. Tests: schema invariant, parity, wrong/no-key reopen (`ftsSearch.test.ts`, `ftsEncryption.test.ts`). | Phase 4 (done) |
| G6 | P1 | **`.nyxbak` carries SQLite tables only.** Fixed in Phase 4 (2026-12-20): `mediaKeys` and `attachments` join `BACKUP_TABLE_FRAME_TYPE` (25 tables, frame type 8 `Attachment`), sealed under a key derived from the backup key, chunked at 4 MiB, capped at 500 MiB each, and strictly validated on restore (exact fields/types/ids/parts/digest, all media keys opened, sample blob SHA-256 + secretstream final tag). `client-restore-drill` seeds, exports, restores and re-exports two attachments byte-identically. Old clients reject frame type 8, so they cannot restore new archives until updated. Hosted backup/SVR/TEE stay rejected. | Phase 4 (done) |
| G7 | P1 | **PIR/OPRF/OHTTP were off in server defaults and PIR was off in client defaults.** Resolved 2026-12-25: server and client flags default ON; missing OHTTP/PIR/KT/VAPID config fails boot via `validateRequiredFeatureConfig`, and the production guard rejects explicit off. Phase 6 (2026-12-20) production profile bakes `VITE_OHTTP_ENABLED=1`, `VITE_OHTTP_TOKEN_MODE=on`, `VITE_PIR_ENABLED=1`, `VITE_PIR_OPRF_ENABLED=1`, injects and asserts the two PIR secrets, and the VPS env guard requires `OHTTP_ENABLED=1`, `PIR_ENABLED=1`, `PIR_OPRF_ENABLED=1` plus OHTTP/PIR keys before restart; `/settings/privacy` reports `active` only after fresh round trips (not merely configured). Operator pre-deploy gates (production `oprf:readiness`, `test:e2e:pir`/`ohttp`, round-trip evidence, fresh mesh scale measurement) are documented in `docs/10` §10.19; local 2026-11-29 round trips are green, and the 2026-12-20 sim readiness run fails closed with `missing=1`. | Phase 6 (default-on enforced; production operator gates pending) |
| G8 | P1 | **Conversation tokens are bearer without a per-sender quota.** Fixed in Phase 5 (2026-12-20): `server/src/utils/privacyPass.ts` adds a separate `'send'` scope with Redis nullifiers `pp:send-issued:<64-hex tag>` / `pp:send-spent:<64-hex tag>` and 24 h TTL; `POST /api/groups/pp/issue` accepts `scope: 'send'` with single-use proofs. After Phase 8G the old `POST /api/messages` route is gone; `POST /api/mailbox/post` always consumes the handle/epoch-scoped proof, rejects replay/cross-epoch proofs and fails closed with `403 PP_PROOF_REQUIRED`/`PP_PROOF_SPENT` (8F removed the `PP_SEND_REQUIRED` toggle). A stored idempotent retry returns `duplicate: true` before proof redemption. Client stock is separate (`nyx_pp_send_tokens`): retries once with a fresh proof on `PP_PROOF_REQUIRED`/`PP_PROOF_REJECTED`, and does not retry `PP_PROOF_SPENT`. | Phase 5 (done; mailbox route in 8C) |
| G9 | P2 | **Supply chain and native fuzzing.** Fixed cargo-audit part in Phase 7 (2026-12-20): `.github/workflows/supply-chain.yml` runs weekly + on demand `cargo audit -D warnings` with `cargo-audit@0.23.0` on all six Cargo.lock files; non-vendored locks were refreshed with `cargo update`, WASM artifacts/manifest rebuilt, and only documented no-fix proc-macro IDs (`RUSTSEC-2026-0173`, `RUSTSEC-2024-0436`) plus known upstream IDs in the unmodified vendored `vendor/signal/spqr` lock are ignored. Local `cargo-audit 0.23.0` run passed all six; the dispatched CI run 50783908709 succeeded on all six locks, and third-party actions are now pinned to full commit SHAs (`server/tests/supplyChainWorkflow.test.ts`). Residual: native fuzzing still covers the sidecar framing only. | Phase 7 (cargo audit done; CI green) |
| G10 | P2 | **External audit not started.** `docs/36` was refreshed on 2026-12-24 and narrowed to NYX-specific surfaces (OHTTP message path, PIR/OPRF, Privacy Pass/conversation tokens, NYX-SS1 sealed sender and opaque mailbox, at-rest search/backup, media sanitization, KT v2 fork, SPQR); `docs/audit/README.md` was created as the engagement/findings tracker, with the findings table empty. The packet has not been sent and no reviewer is engaged (operator action, no external reviewer access from this workspace). | Phase 7 (packet refreshed + tracker; review not sent) |
| G11 | P0 | **Sender, recipient, and IP metadata are still visible on the message path.** Verified 2026-12-21 (historical route, since removed in 8G): `POST /api/messages` authenticated with conversation tokens carrying sealed `userId` values, accepted `targetRecipients`/`targetDeliveryTokens`, stored `Message.conversationId`/`senderId`, and relayed by account id. Phase 8C/8D/8G replaced that route with opaque `MailboxItem` rows and sealed post/pull over OHTTP; rows have no sender/recipient account or conversation column. 8E core implemented 2026-12-23: direct 1:1 mailbox tokens come from the shared initial session seed (not conversation+user), handles rotate daily (`nyx-mailbox-v2:<epoch>` from the grant token), `MailboxGrant` stores only hash/expiry, anonymous `/api/mailbox/grant` renews without member token/account lookup, pulls require the live grant and delete grants on ban/logout-all/kick/leave/purge, and clients batch current+retained handles with sealed `COVER` items. Offline-invite bootstrap moved to anonymous OHTTP `POST /api/groups/invites/claim`: Redis entries are keyed by a device-key claim tag and the client proves possession with ML-DSA-65, so the API sees no account JWT or account lookup at claim time. WSS/WebTransport no longer carries mailbox wake subscriptions; sealed delivery uses OHTTP polling and content-free push. Remaining: WSS/WebTransport calls/key sync/device link/ticket issuance and sidecar IP are account-bound, and the claim still shows a pseudonymous public-key tag to the API. | Phase 8 (8C/8D/8G done; 8E core done) |

### 45.4.1 Adopt / reject boundary

Adopt: OHTTP for message routes, `mp4san`/`webpsan` + filename sanitization,
second KT auditor implementation and auditor freshness, SPQR proof CI, FTS5 in
the encrypted SQLite (Phase 4 uses built-in `trigram`; the Signal tokenizer
was not ported because `trigram` already matches the old Unicode/CJK substring
behavior), attachment backup with derived media key, Privacy Pass send quotas,
`cargo audit` and native fuzzing; Phase 8's hybrid sealed sender (opaque
mailbox for messages, rotating recipient handles, KT-backed sender assertion,
Privacy Pass send proofs, OHTTP pull).

Reject (do not propose again): SVR2/SVR3, hosted backup, TEE; multi-device,
provisioning, device-transfer, storage service; phone numbers, CDS SGX,
account-bound sender certificates; full zkgroup/pairing integration (Tier B
exceptions stay primitive-scoped under §45.2.1); protobuf/gRPC rewrite;
RingRTC native stack; onion/mixnet; SFU
multi-party; splitting `crypto.worker.ts`; Signal's `SenderCertificate`/UAK/
zkgroup, or libsignal `sealed_sender.rs` code and wire format.

## 45.5 Implementation plan

Order is by risk removed per unit of work. Every phase ends with
`pnpm -r run build`, `npx tsc --noEmit` per package, unit tests, `pnpm run lint`
(oxlint 0/0), `node scripts/check-pq-only.mjs`, `pnpm run check:status`, and
`pnpm run format:check`. E2E changes update `web/e2e/required-tests.json` and
the snapshot in the same change.

### Phase 1 — OHTTP for message and conversation-token routes (G1)

- [x] Add allow rules and body limits for the real token-scoped routes:
  `POST /api/messages`, `GET /api/messages/:conversationId`,
  `GET|POST /api/messages/:conversationId/receipts`,
  `POST /api/messages/:conversationId/ack`,
  `POST /api/messages/:conversationId/view-once-opened`,
  `GET /api/conversations/:id/metadata`, `GET /api/presence/:conversationId`,
  `POST /api/presence/:conversationId/poll|typing|away`. There is no
  `GET|PATCH /api/messages/:id` route; `DELETE /api/messages/:id` uses
  `requireAuth` and stays out of the allowlist. (Historical: all `/api/messages`
  routes were removed in Phase 8G; sealed traffic uses `POST /api/mailbox/post`
  and `POST /api/mailbox/pull` over OHTTP.)
- [x] Pass `viaOhttp: true` at every token-scoped `conversationFetch` call site
  (`store/message.ts`, `deliveryReceipts.ts`, `payloadAck.ts`, `Lightbox.tsx`,
  `main.tsx`, group metadata). Keep fail-closed behaviour: no direct retry
  after an envelope failure.
- [x] Do not put JWT-authenticated routes in the allowlist (for example
  `DELETE /api/messages/:id`); document the socket / WebTransport residual in
  `docs/03`, `docs/28`, `docs/44`.
- [x] Tests: allowlist accept/reject per route; unit test that every token-scoped
  call passes the flag; gateway-down E2E added to `web/e2e/ohttp.spec.ts`
  (send fails visibly, no direct `POST /api/messages`).
- [x] Latency re-measured with `scripts/measure-ohttp-latency.mjs` (2026-12-23,
  local sim stack, 30 iterations): GET prekey direct mean 12.3 ms / OHTTP 118.7 ms
  (+106.4 ms), POST groups/sync direct 11.7 ms / OHTTP 81.5 ms (+69.8 ms), mean
  added round trip **88.1 ms**; loopback/shared-host baseline, production WAN
  still unmeasured.
- Docs: `docs/12` allowlist list, `STATUS.md` `VITE_OHTTP_ENABLED` row,
  `docs/44` §44.17.

### Phase 2 — Media sanitization (G2) — done

- [x] Vendor `mp4san` and `webpsan` (MIT, `NOTICE` §5) as the raw WASM validator
  in `packages/mediasan-wasm`; strip video/WebP metadata before upload and
  reject files that fail validation.
- [x] Strip bidi override and control characters from display filenames
  (`sanitizeDisplayFilename`; the original `File` is never modified).
- [x] Extend `prepareMediaForUpload` to cover MP4/video, WebP, PDF and
  OOXML/ODF documents; keep the existing image path. Unsupported video/doc
  formats fail closed with `MediaSanitizationError`.
- Tests: `mediaSanitizer.test.ts` (WASM vectors for MP4/WebP, PDF/OOXML,
  rejection), `mediaUpload.test.ts`, `fileUtils.test.ts`, and the parser fuzz
  targets `sanitizePdfDocument`/`sanitizeZipDocument` in `fuzzParsers.test.ts`.
- Residual: PDF/OOXML/ODF parsing is hand-written JavaScript (PDF regexes and a
  ZIP rewriter), not upstream Signal code. Treat it as unreviewed; external
  review is tracked under G10.

### Phase 3 — Key Transparency honesty and hardening (G3) — done in code + sim

- [x] Keep the SHA-256 index (PQ-only rule) and state the privacy residual in
  `docs/32`/`docs/34`; do not reintroduce ECVRF.
- [x] Run a second, independent auditor implementation from upstream Java on a
  host separate from the log and from `pir-b-ops`; configure at least two
  `auditorKeys` and require a fresh signed tree head from each configured
  auditor. **Done 2026-12-20:** modified Java fork `server/kt-auditor-java-v2`
  (AGPL-3.0 fork of upstream at NOTICE §4 pin; ML-DSA-65 + NYX v2 TBS, own
  protobuf `state.pb`) on `auditor-java` (`10.44.0.7`), separate key/volume and
  `nyx.host` label in the sim; `nyx-kt-v2-init` creates the second key/name
  (`-add-second-auditor` upgrades an existing config without changing the log
  identity); verifier fixtures/tests cover two auditors, missing head, and stale
  (>7 days) head; `scripts/sim/smoke.sh` verifies both auditors have different
  keys/no `ktdata` and that the Go log accepts heads signed by both. Production
  install of `ops/systemd/nyx-kt-auditor-java-v2.*` on the new host is manual,
  including its loopback `/metrics` exporter (`:9469`, same metric names as Go)
  and the Prometheus agent scrape file.
- [x] Evaluate querying KT through PIR or an OPRF-wrapped index so the log
  operator does not see `search_key`; decide with a written trade-off in
  `docs/34` §34.8 (not adopted now: OHTTP/anonymous route already hides the
  requester, OPRF changes index derivation and adds an online dependency, PIR
  snapshots do not carry append-only KT proofs).
- [x] Decide explicitly whether `unverifiable`/`unknown-subject` stay fail-open;
  keep them fail-open and record the reason next to `checkLog` in
  `web/src/lib/peerIdentityTrust.ts`; all non-confirmed verdicts are now stored
  on the pin (`ktLastVerdict`/`ktCheckedAt`) and covered by tests.
- [x] Add interop tests against upstream `cmd/kt-client` fixtures. **Done
  2026-12-20:** upstream `cmd/kt-client` at pin `836eac7b` speaks the v1 gRPC/VRF
  API, so its client surface was ported to v2 in `server/kt-query/clientv2/` +
  `cmd/nyx-kt-client-v2` (HTTP `/config`/`/search`/`/distinguished`/`/monitor`,
  gRPC update/audit/tree-size, `-fixture` export). `search-upstream-client` was
  generated by that client against the sim v2 log with both auditors and is
  verified by the WASM client in `keyTransparencyV2.test.ts`; v2 coverage also
  includes Go log fixtures (incl. two/missing/stale auditor heads) and official
  Java auditor vectors → Go auditor (`katie_test_vectors.pb`).

### Phase 4 — Local search and backup (G5, G6) — done

- [x] Add an FTS5 virtual table in the existing SQLite3MC schema. **Done
  2026-12-20:** schema v2 adds `messages_fts` (`messageId UNINDEXED`,
  `conversationId UNINDEXED`, `fingerprint UNINDEXED`, `content`, `tokenize =
  'trigram'`) plus delete/payload-update triggers (`web/src/lib/storage/schema.ts`).
  `createSqliteSearchStore` (`sqliteStores.ts`) and `store/messageSearch.ts`
  sync only changed rows by fingerprint and query FTS candidates before the
  exact substring filter. The Signal FTS5 tokenizer port was **not needed**:
  `unicode61` cannot match the old cross-word/CJK partial-substring behavior,
  while built-in `trigram` supports Unicode case folding and CJK substrings
  with the same final results as the old index (parity test). The old
  `searchIndex.ts` class remains only as a parity/bench reference and no longer
  applies a 20,000-message default cap.
- [x] Prove FTS content stays inside the encrypted page file. **Done:**
  `web/src/lib/storage/__tests__/ftsEncryption.test.ts` creates the schema and
  FTS rows through SQLite3MC WASM with ChaCha20, closes, and shows that
  reopen without a key or with a wrong key fails (`SQLITE_NOTADB`) while the
  right key reads the FTS row; FTS shadow tables are in `main` and no other
  database is attached. The Node test environment has no OPFS/raw page-file
  access via the WASM public API, so raw ciphertext bytes on disk are not
  inspected there (SQLite3MC encrypts the main page file).
- [x] Add attachments and media keys to `.nyxbak` with a derived key and strict
  validation; restore verifies a sample blob; update `client-restore-drill`.
  **Done:** `web/src/lib/backupAttachments.ts` adds `mediaKeys`/`attachments`
  (frame type 8 `Attachment`, total 25 tables), derived attachment key
  `SHA-256("nyx-backup-attachment-key-v1" || 0x00 || backupKey)`, deterministic
  nonce/AAD, 4 MiB ciphertext chunks, 500 MiB per-attachment cap, exact
  field/type/size/part/digest validation, all media-key seals opened, and
  sample SHA-256 + secretstream verification before writing. `backupRestore.ts`
  wires the context through live export/restore.
  `web/scripts/client-restore-drill.ts` seeds two encrypted attachments and
  checks archive frame type 8, restore, sample verification, deterministic
  re-export, and zero writes on negative controls.
- Tests: schema invariant and triggers (`ftsSearch.test.ts`), FTS parity with
  the old index (`ftsSearch.test.ts`), encrypted-DB reopen (`ftsEncryption.test.ts`),
  backup size bounds / chunking / strict validation / tamper, sample, reorder
  and truncate rejection (`backupAttachments.test.ts`; generic archive
  tamper/reorder/truncate also in `backupFormat.test.ts`).

### Phase 5 — Proofs, quotas, and CI hardening (G4, G8)

- [x] Add a scheduled ProVerif job and a weekly hax/F* job for
  `vendor/signal/spqr` (mirror the upstream workflows); pin tool versions;
  failures block the scheduled run. **Done:** `.github/workflows/proofs.yml`
  (Monday 03:00 UTC + `workflow_dispatch`): `proverif.2.05` models, extracted
  ProVerif, F* `v2026.03.24` with hax `0.5.0` on x86_64 and arm64 GF16; it
  invokes `python3 hax.py` because the vendored file is not executable.
- [x] Use Privacy Pass tokens as anonymous per-epoch send quota for
  token-scoped sends: single-use proofs bound to the conversation's current
  epoch, reject replay.
  **Done:** separate `'send'` scope in `server/src/utils/privacyPass.ts` and
  `web/src/lib/privacyPass.ts`; `/api/groups/pp/issue` supports `scope: 'send'`
  (batch of single-use proofs for the current epoch; 1:1 via member token),
  the sealed send route accepts `ppProof` and stores issued/spent nullifiers as
  `pp:send-issued:<64-hex tag>` / `pp:send-spent:<64-hex tag>` (the HMAC tag
  binds the recipient handle, epoch, and commitment; replay and cross-epoch
  proofs are rejected). After Phase 8G this runs on `POST /api/mailbox/post`
  (the old `POST /api/messages` route is removed). Stored idempotent retries
  return `duplicate: true` before proof redemption; the client retries once on
  `PP_PROOF_REQUIRED`/`PP_PROOF_REJECTED` but not on `PP_PROOF_SPENT`. Since 8F
  the proof is always required; the old `PP_SEND_REQUIRED` toggle is gone.
- [x] Rename native fuzz coverage for SPQR/KT protobuf parsers if crate tests
  do not already cover them. **Done:** crate tests already cover both surfaces
  (`vendor/signal/spqr/src/chain.rs` malformed serialized state/next key;
  `packages/keytrans-v2/tests/v2_fixtures.rs` tampered proofs/fixtures and
  `web/src/lib/__tests__/keyTransparencyV2.test.ts` WASM parser cases), so the
  nightly native job stays explicitly framing-only (`fuzz-sidecar`) and the
  web parser fuzz remains the user-facing parser oracle.

### Phase 6 — Turn private defaults on (G7)

- [x] Follow the operator order in `docs/10` §10.18–§10.19: OPRF seed, populate
  `oprfIndex` (login path; no server-side backfill is possible), PIR
  sidecars A/B, PIR manifest/signing keys, OHTTP keys, relay, then set
  `PIR_ENABLED=1`, `OHTTP_ENABLED=1`, `VITE_PIR_ENABLED=1`,
  `VITE_PIR_OPRF_ENABLED=1` in the production profile. **Done:** `deploy.yml`
  bakes `VITE_OHTTP_ENABLED=1`, `VITE_OHTTP_TOKEN_MODE=on`,
  `VITE_PIR_ENABLED=1`, `VITE_PIR_OPRF_ENABLED=1`, injects and asserts
  `VITE_PIR_MANIFEST_KEYS`/`VITE_PIR_RELAYS`, and the VPS env guard requires
  `OHTTP_ENABLED=1`, `PIR_ENABLED=1`, `PIR_OPRF_ENABLED=1`, OHTTP keys and
  `PIR_SERVERS`/`PIR_MANIFEST_KEYS`/`PIR_SIGNING_KEYS` before `pm2 delete`.
  Since 2026-12-25 the repo defaults are ON too: `validateRequiredFeatureConfig`
  fails boot without OHTTP/PIR/KT/VAPID config and only explicit off disables
  them (test-only); the production guard rejects explicit off.
- [x] Gate before flipping: `pnpm --filter nyx-server run oprf:readiness --
  --require-ready`, `test:e2e:pir`, `test:e2e:ohttp`, round-trip evidence per
  flag (metrics/DB rows), and a fresh scale measurement on the mesh.
  **Done in repo/harness:** gate sequence and local evidence recorded in
  `docs/10` §10.19; local readiness re-checked 2026-12-20
  (`missing=1` rejects an unready sim DB, exit 1). Production VPS readiness,
  E2E, round-trip and mesh scale measurement are operator pre-deploy steps
  (no production host access here) and must be recorded before production
  traffic.
- [x] Record the result in `docs/10` and `STATUS.md`; the repo default may stay
  off for self-host without the sidecars, but the production profile must be
  on and documented. **Done:** `docs/10` §10.6/§10.19 and `STATUS.md`
  `## Production profile`, with `check:status` enforcing the deploy claims.

### Phase 7 — Supply chain, audit, and scale evidence (G9, G10)

- [x] Add `cargo audit -D warnings` for `server/transport-sidecar`,
  `packages/spqr-wasm`, `packages/keytrans-v2`, `packages/keytrans-wasm-v2`,
  `tools/hpke-xwing-vector`, `vendor/signal/spqr` (scheduled at least weekly).
  **Done (2026-12-20):** `.github/workflows/supply-chain.yml` (weekly Monday
  05:00 UTC + dispatch, `cargo-audit@0.23.0`); non-vendored locks refreshed to
  clear advisories and WASM artifacts manifest rebuilt; only documented no-fix
  proc-macro IDs and known unmodified upstream vendored-lock IDs are ignored.
  Local audit passed all six; CI run of the new workflow pending.
- [ ] Refresh `docs/36` scope after Phases 1–4, send it for external review, and
  track findings in a new document under `docs/audit/README.md`.
  **Partially done (2026-12-24):** `docs/36` rewritten in English and refreshed
  through Phase 8 (NYX-SS1 sealed sender/opaque mailbox); `docs/audit/README.md`
  tracker created with empty findings table. **Not sent and no reviewer engaged**
  (operator action).
- [ ] Re-run the k6 1×/5× and PIR latency measurements on the current topology
  with a separate load generator; publish numbers in `docs/41`/`docs/42`.
  **Partially done (2026-12-20):** fresh local PIR bench and OHTTP added-latency
  numbers published in `docs/41` §41.9 and `docs/42` (PIR p95 11.252 ms on a
  busy shared host; research target ≤10 ms missed, regression gate passed).
  k6 1×/5× and the 5-host topology were **not** rerun: no separate load
  generator is reachable here and the local 4-core host is saturated. Existing
  2026-12-11 numbers remain in `docs/44` §44.16.7.
- [ ] Collect field data for ASN/NAT heuristic false positives.
  **Blocked pre-launch (2026-12-20):** services are offline with no live
  registration traffic. Shadow-mode runbook and PromQL queries are in `docs/10`
  §10.16; collect a ≥14-day shadow baseline before enabling the guard.

### Phase 8 — Sealed sender and unlinkable delivery (G11; 8A–8I done; 8H closed 2026-12-25 as non-goal)

**Design decision (2026-12-21): combine, do not replace.** Implementation landed in 8A–8I; 8H was closed as a non-goal on 2026-12-25. Keep NYX's
PQ/hybrid identity, SPQR/group envelope, OHTTP, Privacy Pass, KT, at-rest
sealing, 8 KB padding, 15-minute buckets, and the mailbox/pseudonym model.
Add one outer sealed layer over the existing E2EE content and move chat
delivery into the same opaque mailbox used for group key envelopes. Do not
copy Signal's libsignal sealed-sender implementation, protobuf wire format,
Unidentified Access Keys, zkgroup, or server-issued account-bound sender
certificates.

**Verified starting point (2026-12-21; the old `/api/messages` route was
removed in Phase 8G and is kept here as design history).**

- `POST /api/messages` was token-authenticated and reached OHTTP, but the
  request still carries `conversationId`, `targetRecipients` (account ids),
  optional `targetDeliveryTokens`, and `senderPseudonym`; the route resolves
  `senderUserId` for block/message-request checks, relays to account ids with
  `sendJsonToUser`, and pushes by account id/conversation id
  (`server/src/routes/messages.ts`). 1:1 `Message.senderId` is `NULL` and
  group rows store the pseudonym, but `Message.conversationId` and the
  membership rows remain server-side.
- `UserHiddenConversation` maps `tokenHash` to `userId` sealed as `ENC2`;
  the server holds the at-rest key, so "the route never resolves userId" is
  a code-path property, not cryptographic blindness against the running
  service (`server/src/utils/conversationAuth.ts`,
  `server/src/utils/routingIdentity.ts`, `server/src/utils/atRestSecrets.ts`).
- The group mailbox is key-distribution only (`KEY_REQUEST`,
  `KEY_ENVELOPE`, `META`, `COVER`), has `conversationId` in the row/path,
  and its post/pull routes are deliberately absent from
  `OHTTP_DEFAULT_ALLOWLIST` (`packages/shared/src/ohttp.ts`,
  `server/src/utils/groupMailbox.ts`, `web/src/lib/groupMailbox.ts`).
  Tags are `HMAC(grantToken, "nyx-mailbox-v2:<UTC day epoch>")`; pseudonyms and delivery
  tokens live in encrypted group metadata and rotate with epochs, but the
  server's membership rows still hold sealed user ids.
- OHTTP hides client IP from the API host; the relay sees IP + ciphertext
  and the API gateway sees the decrypted path/headers/body
  (`server/src/ohttp/relayApp.ts`, `server/src/ohttp/gateway.ts`). The
  long-lived WSS/WebTransport connection still authenticates with the
  account access JWT or `/api/auth/transport-ticket` (`{id, deviceId}`,
  15 s) and the sidecar sees IP for calls and key sync
  (`server/src/routes/auth.ts`, `web/src/lib/transportClient.ts`,
  `server/transport-sidecar/src/main.rs`). Mailbox wake subscriptions were
  removed; sealed delivery polls the OHTTP mailbox and wakes via content-free
  Web Push.
- Privacy Pass `'send'` is a random 32-byte token + SHA-256 commitment,
  epoch-bound and always required on sealed send since 8F; issuance is
  authenticated by the member/group token and the calls are not blind
  credentials (`server/src/utils/privacyPass.ts`,
  `server/src/routes/groups.ts`, `web/src/lib/privacyPass.ts`).
- Existing coarse metadata is kept: 8 KB mailbox padding, `messageTimeBucket`
  15-minute buckets, cover traffic and group release jitter.

**Signal → NYX mapping (from `~/signal` at the current checkout).**

| Signal artifact | What it does | NYX decision |
|---|---|---|
| `CertificateGenerator`, `CertificateController`, `DeliveryCertificate` | Server signs a short-lived sender certificate (sender UUID, device id, identity key, expiry; optional E164). | Do not copy. Account-bound server certs are a §45.6 non-goal and were rejected in `docs/44` §44.16.1 (H3). Use a sender assertion inside the sealed payload: sender account id + device/identity key + ML-DSA-65 signature, verified by the recipient against its KT pin/trust store. No server-issued cert reveals who asked for it. |
| `Unidentified-Access-Key` (16 bytes) and Group Send Endorsement tokens | Authorize an anonymous send to one recipient/group. | Keep Privacy Pass `'send'` as the anti-abuse credential and recipient delivery handles for addressing; do not add UAK or zkgroup. |
| `MessageController` anonymous `PUT /{destination}` + `MessagesAnonymousGrpcService` | Resolve destination from URL/body, accept a sealed envelope with no source account. | NYX outer route addresses a rotating recipient handle, not an account id; server returns an ack only, never resolves sender account. |
| `sealed_sender.rs` SSv1/SSv2 + `SealedSenderMultiRecipientMessage` | Curve25519/ECDH + AES-CTR-HMAC protobuf (v1), X25519 KEM + AES-GCM-SIV flat format (v2). | Do not vendor or port. New `NYX-SS1` format using existing PQ primitives (`sealForDevice`/PQ box, worker AEAD) and existing group sender keys; no protobuf, no classical crypto. |
| Signal server queues (`MessagesManager`) | Per-recipient delivery queues; still know recipient/time/IP. | Generalize NYX `GroupMailboxItem` into an opaque mailbox; hide sender/conversation in row and route, batch pulls over OHTTP. Recipient/time/IP residual is reduced, not fully eliminated. |

**Target design.**

```
sender: inner = existing E2EE content + sender assertion (+ group envelope)
        outer = NYX-SS1(recipientHandle, keyWrap, ciphertext, padding bucket)
        POST /api/mailbox/post   (OHTTP + Privacy Pass send proof, no JWT/token headers)
relay: sees IP + OHTTP blob only
API:   stores MailboxItem(recipientTag, ciphertext, bucket, expiresAt)
       no senderId, no conversationId, no targetRecipients, no userId lookup
recipient: batched POST /api/mailbox/pull over OHTTP by rotating tags
           verify sender assertion against KT → open existing E2EE content
```

Group fan-out wraps the single group ciphertext key for each recipient's
device; it does not duplicate the ciphertext per recipient. The same mailbox
carries group key envelopes and chat envelopes so there is one delivery
mechanism, not two.

**Research findings and solutions (2026-12-21).**

Research checked `~/signal` (server/client sealed sender, certificate and
Privacy Pass code, `libsignal` `sealed_sender.rs`), Signal documentation, RFC
9458 (OHTTP), RFC 9576/9577/9578/9474 (Privacy Pass), RFC 9298 (MASQUE),
Signal Private Group System papers, and metadata-privacy papers/systems
(PoPETS 2024 SoK, Loopix, Nym, Groove, Express, PIR, Signal ORAM). No
reference gives full no-graph/no-trace metadata privacy by itself. Each system
hides some metadata and pays in latency, trust, or operational cost.

| Finding | Solution to put into Phase 8 | Reference and constraint |
|---|---|---|
| Mailbox is key-only, carries `conversationId`, and post/pull are not in the OHTTP allowlist. | Use one `MailboxItem` with no `conversationId`; add `POST /api/mailbox/post` and `POST /api/mailbox/pull` to `OHTTP_DEFAULT_ALLOWLIST` with body limits and `withToken: false`; batch several recipient tags per pull. Strip the relay's stable IP-derived `x-nyx-ohttp-client-tag` before the API for sealed routes and rate-limit at the relay or by Privacy Pass/handle. Delete the old group mailbox route at cutover (one writer). | OHTTP is for discrete request/response and needs relay/gateway non-collusion (RFC 9458; IETF OHTTP WG). Before 8D, the relay forwarded a stable HMAC(IP) tag to the API (`server/src/ohttp/relayApp.ts`, `server/src/utils/clientIp.ts`, `clientRateLimitTag`); sealed mailbox routes now strip it at the gateway, while non-sealed OHTTP routes still forward it for rate limiting. |
| `UserHiddenConversation` stores `userId` as `ENC2`; the server has the key. | Split sealed `MailboxCredential` rows from account membership: store only token hash, epoch, expiry and tag, with no `userId` or FK. Group admin/kick/rotate already use capability hashes and epoch; sync/mailbox auth needs only token possession. Move 1:1 block/message-request checks to client-side filtering plus report-reveal, or a separate abuse table that cannot be joined to mailbox rows. Document account-deletion/logout-all revocation (client presents local token list, or TTL + epoch). Do not copy Signal `zkgroup`/KVAC now: no concrete requirement passes the "simpler design" test, and it adds complex classical anonymous credentials; any use needs a Tier B exception under §45.2.1. The 2026 PQ private-group proposal is research, not deployed or audited. | Signal Private Group System stores encrypted membership entries and uses anonymous credentials/ZK proofs so the groups server checks an entry without knowing the account (CCS 2020; Signal blog). It is classical-only and heavy; the 2026 PQ proposal replaces it with key-rerandomizable signatures but is not a shipped library. NYX should remove the stored account join first, not import zkgroup. |
| `POST /api/messages` still has `targetRecipients`/`targetDeliveryTokens` and resolves `senderUserId`. | Replace the outer write with per-item `POST /api/mailbox/post`: rotating recipient handle, `NYX-SS1` ciphertext, `ppProof`, bucket and idempotency. Server receives no conversation id, no account-id target list, stores no sender, and does not call blocker/message-request/account lookups or `sendJsonToUser(userId)`. One group ciphertext plus a key wrap per recipient device. Push is content-free wake-up through an opaque capability, or off in strict mode. | Signal anonymous `MessageController` accepts a sealed envelope without the sender account, but its multi-recipient path still resolves every recipient account and its server still sees recipient/timestamp; NDSS 2021 "Improving Signal's Sealed Sender" shows recipient/timing and receipts still leak. Copy only the separation of sender from envelope, not the queue/recipient model. |
| WSS/WebTransport uses access JWT or `{id, deviceId}` transport ticket; sidecar sees IP+account. | Messaging uses OHTTP pull/poll first, with no account-bound wake socket; `mailbox:wake`/`mailbox:subscribe` were removed from the client, Node gateway and Rust sidecar. Replace the remaining account JWT/transport ticket on calls/key sync/device link with an opaque random delivery capability: server stores hash → channel, no `userId`; issue over OHTTP/Privacy Pass, rotate per session/epoch; keep single-active-device and ban checks at issuance/rotation. If low-latency WebTransport is still needed, put it behind a separate MASQUE/CONNECT-UDP or TLS-proxy trust domain with no account JWT; the proxy sees client IP and the API sees proxy egress IP, so this is not no-trace. Calls/key sync stay account-bound and are marked as leaks; presence/typing are token-scoped REST in the OHTTP allowlist. | OHTTP is not a streaming protocol; the IETF OHTTP WG points to CONNECT/MASQUE or transport proxies for general traffic. Signal TLS Proxy hides client IP from Signal behind a proxy that sees client IP and traffic timing, and exists for censorship resistance, not anonymity. RFC 9298 and Cloudflare Privacy Proxy have the same non-collusion assumption. |
| Residual: recipient handle, relay IP and coarse timing remain visible. | Phase 8 reduces linkage (rotating handles, batched pulls, 8 KB padding, 15-minute buckets, cover traffic, no stable API IP tag) but does not achieve full metadata privacy. 8H closed those stronger options as a non-goal on 2026-12-25. | Existing two-server XOR-PIR (`docs/42`) has fixed records up to 16 KB, 2 KB default, dirty refresh every 3 min / daily 04:15 and local p95 11.252 ms; extending it to mailboxes still hides only reads, not write targets, needs independent non-colluding operators, and does not fit instant delivery. ORAM/TEE is rejected; Signal's ORAM is an enclave contact-discovery component. Mixnet (Nym/Loopix/Groove) hides network IP/timing, but the destination still sees account/recipient if the app exposes it, and adds seconds-to-32 s latency plus cover bandwidth (Groove: ~32 s at 1M users/50 buddies, ~100 MB/month, +50 mW). |
| Privacy Pass is a quota token, not an unlinkable credential. | Keep current token scheme only with the membership split and OHTTP issuance so the server has no stored account link. A standard Blind RSA/VOPRF pilot is allowed only as a Tier B exception under §45.2.1 and 8I, after 8F tests whether the simpler token-only design is enough; if approved, use a dedicated short-lived rotating key, separate suite/flag, no silent fallback, and a "not quantum-safe" label. | RFC 9578 defines VOPRF P-384 and Blind RSA 2048; RFC 9474 §7.7 says Blind RSA is not post-quantum ready. A 2025 PQC survey reports no deployed PQC Privacy Pass. Signal's `PrivacyPassIssuerClient` uses Blind RSA 2048 for content-proxy tokens, not for sealed sender. |

**8A frozen contract (2026-12-21).** This was the contract for 8B–8G; those
items implement it. `packages/shared/src/sealedSender.ts` is the single source
for the wire fields.

| Actor | Sees | Does not see / required boundary |
|---|---|---|
| OHTTP relay | Client IP, timing, encrypted OHTTP blob and size | Inner path/body, recipient tag, sender or content. It rate-limits by IP and never forwards a stable `x-nyx-ohttp-client-tag` to the API on sealed routes. |
| OHTTP gateway | Decrypted `POST /api/mailbox/post` / `pull` path, headers and body (`recipientTag`, `NYX-SS1` bytes) | Plaintext content, sender account, conversation id or account credential. Logs and metrics are content-free. Holds only under relay/gateway non-collusion (RFC 9458). |
| API (Express) | `MailboxItem` rows (`recipientTag`, `kind`, sealed payload, bucket, expiry, `seq`) and tags presented in a pull | Sender/recipient account or conversation id. It must not resolve `userId`, call blocker/message-request lookups, `sendJsonToUser(userId)`, or push by `userId`/`conversationId` on the sealed path. |
| Redis | Mailbox rate-limit keys and account-bound presence/call state | Sealed payload, sender account or conversation link for mailbox items. Sealed routes use handle/PP hashes, not a stable account tag. Calls, presence and typing remain account-bound residual. |
| Postgres | `MailboxItem` with no account or conversation columns; `MailboxCredential` with no `userId`/FK | A join from a mailbox row to `User`, or a sender/conversation column. Old `Message`/`GroupMailboxItem` rows are removed at cutover. Account tables stay for login, keys and admin capability. |
| Push service | Device push endpoint and wake-up timing | Message content, sender account, conversation id. Push is a content-free wake-up only; recipient device and timing remain residual. |
| WebTransport/WSS sidecar | IP and account JWT/transport ticket while used for calls, presence or typing | Sealed message delivery. Messaging uses OHTTP pull first; a kept low-latency transport is a separate MASQUE/TLS-proxy trust domain, not no-trace. |

**Link before cutover (historical).** Before 8G, `UserHiddenConversation` stored
`conversationId`, `tokenHash`, `tokenEpoch`, `readerTag` and sealed `userId`
(`ENC2`). The service holds the at-rest key, so a presented membership token
resolves the account and conversation. `GroupMailboxItem` carried
`conversationId` and key-only envelopes, and `Message` rows kept
`conversationId`. Before 8D, OHTTP hid the client IP from the API, but the relay
forwarded a stable HMAC(IP) `x-nyx-ohttp-client-tag`; the relay sees IP plus the
encrypted OHTTP blob, and the gateway decapsulates the inner HTTP request. The
separation only holds if relay and gateway do not collude. 8C moved mailbox
post/pull into the OHTTP allowlist, 8D strips the stable tag on sealed routes,
and 8E split `MailboxCredential` from account membership.

**Frozen `NYX-SS1` v1 wire contract.** The outer envelope is binary,
big-endian, with this exact layout:

| Field | Size / value |
|---|---|
| magic | 4 bytes ASCII `NYS1` (`0x4e595331`) |
| version | `u8 = 1`; any other value is rejected |
| kind | `u8`: `1=MESSAGE`, `2=KEY_REQUEST`, `3=KEY_ENVELOPE`, `4=META`, `5=COVER`, `6=RECEIPT`, `7=VIEW_ONCE` |
| recipientHandle | 32 raw bytes (HMAC-SHA256 handle; displayed on the wire as 43-char base64url) |
| bucket | `u64` UTC 15-minute bucket index: `floor(unixMs / 900000)` |
| sealedLen | `u32` length of `sealed` |
| sealed | `pq_box_seal_v2` envelope (magic `NYS2`) sealing the inner canonical JSON to the recipient device X-Wing key |

`MailboxItem.payload` is `base64url` (no padding) of these outer bytes. The
server may parse only the unencrypted outer header to validate `kind`,
`recipientHandle`, `bucket`, `sealedLen` and limits; it must never unseal it.

Inner payload is canonical UTF-8 JSON (fixed key order, no whitespace) inside
the PQ seal:

```json
{
  "v": 1,
  "senderUserId": "<uuid>",
  "senderDeviceKey": "<base64url X-Wing public key, 1216 bytes>",
  "senderSigningKeyV2": "<base64url ML-DSA-65 public key, 1952 bytes>",
  "senderUsernameHash": "<optional base64url username hash, 32 bytes>",
  "conversationId": "<uuid>",
  "content": "<existing E2EE content string>",
  "groupEnvelope": "<optional existing v5 group envelope>",
  "sig": "<base64url ML-DSA-65 signature>"
}
```

`groupEnvelope` is present only for groups and keeps the existing v5 rules.
The signature is ML-DSA-65 over this exact transcript:

```
ASCII("NYX-SS1-SENDER-ASSERTION-V1")
|| u8(kind)
|| u32be(len(conversationId)) || UTF8(conversationId)
|| u32be(32) || recipientHandle
|| u32be(len(content)) || UTF8(content)
|| u64be(bucket)
```

The recipient opens the PQ seal with its local X-Wing key, checks that the
outer handle is its own active handle, rejects a future bucket (an older bucket
is accepted because mailbox items live 7 days; the server rejects a non-current
bucket on post), rejects a replay, matches `senderUserId` plus
`senderDeviceKey`/`senderSigningKeyV2` against the KT pin (`peerIdentityTrust`
/ `ktBundleProofV2`), and verifies `sig`. The optional `senderUsernameHash` is
inside the PQ seal only and lets a first-contact recipient check the KT log
before it has the sender profile. Malformed, wrong-recipient, tampered
or oversized input fails closed. A valid signature whose sender/KT anchor is
unknown or unavailable is shown as unverified and is fail-closed for trust.

**Frozen size limits.**

| Limit | Value |
|---|---|
| `NYX-SS1` outer envelope (decoded bytes) | 128 KiB |
| `MESSAGE` `MailboxItem` payload (decoded bytes) | 128 KiB |
| non-`MESSAGE` item payload (control/key/receipt/cover/view-once) | 32 KiB |
| items per `POST /api/mailbox/post` | 32 |
| tags per `POST /api/mailbox/pull` | 32 |
| items per pull | 200 |
| pull response bytes | 1 MiB |
| mailbox TTL | 7 days |
| OHTTP post body | 1 MiB |
| OHTTP pull body | 64 KiB |

The 32 KiB control-item cap fits the sender keys + ML-DSA signature + PQ seal
(minimum about 10 KiB, and a group key envelope about 17 KiB); `MESSAGE` needs
its own 128 KiB cap because an 8 KiB padded E2EE ciphertext is already about
10.9 KiB as base64url, before the signature and PQ seal. Post uses the current
15-minute bucket; a mismatch is rejected (`stale_bucket`).

**Frozen error codes.**

- Local verification: `SEALED_SENDER_UNSUPPORTED_VERSION`,
  `SEALED_SENDER_MALFORMED`, `SEALED_SENDER_OVERSIZED`,
  `SEALED_SENDER_WRONG_RECIPIENT`, `SEALED_SENDER_BAD_BUCKET`,
  `SEALED_SENDER_BUCKET_EXPIRED`, `SEALED_SENDER_REPLAY`,
  `SEALED_SENDER_SIGNATURE_INVALID`, and `SEALED_SENDER_UNVERIFIED` (the item
  is deferred and retried, never shown or trusted while unverified).
- API: `MAILBOX_REJECTED` with `reason` in `too_many_items`,
  `empty_batch`, `unknown_kind`, `bad_tag`, `payload_too_large`,
  `payload_not_base64url`, `header_mismatch`, `stale_bucket`; plus
  `PP_PROOF_REQUIRED`, `PP_PROOF_SPENT`, `PP_PROOF_REJECTED`,
  `RATE_LIMITED`, `INVALID_CURSOR`, `too_many_tags`. Unknown pull tags return
  an empty page, never a lookup error.
- Pull body is `{ tags, after?, limit? }`; response is `{ items, nextCursor,
  truncated }`. Items carry `seq`, `recipientTag`, `kind`, `payload`,
  `createdAtBucket`; no `conversationId`, `senderId`, `userId` or epoch.

**Cutover removals (one writer, no dual path).** At 8G, remove the
`GroupMailboxItem` table and `/api/groups/:id/mailbox[/pull]` routes; remove
`conversationId`, `targetRecipients`, `targetDeliveryTokens` and
`senderPseudonym` from the outer message request; stop writing `Message` rows
and drop the legacy `Message` conversation/sender history table at cutover;
move receipts/view-once to mailbox kinds and remove the old receipt/view-once
writers; remove sealed routing `UserHiddenConversation.userId` from the
mailbox path in favour of `MailboxCredential` (tokenHash, epoch, expiresAt,
recvTag only, no `userId`/FK); and never forward
`x-nyx-ohttp-client-tag` to the API on sealed routes. No permanent dual send
path.

**Exact residual.** Full no-graph/no-trace is not yet achieved. Recipient
handles, relay IP, coarse 15-minute timing, push wake-up timing, and
account-bound calls/presence/typing remain visible; OHTTP depends on relay and
gateway non-collusion. 8H closed stronger metadata privacy (PIR/ORAM/mixnet/MASQUE)
as a non-goal on 2026-12-25.

**Work items.**

- [x] **8A — Threat model and frozen contract.** Update `docs/03` (§3.7.1),
  `docs/28`, `docs/37` §37.3.2 and this document with the actor matrix
  (relay, API, gateway, Redis, Postgres, push service, sidecar), the current
  membership-row link, the OHTTP relay/gateway split, and the exact residual
  "full no-graph/no-trace is not yet achieved". Freeze `NYX-SS1` fields,
  error codes, size limits and which existing tables/fields are removed at
  cutover. One writer only (§45.1): no permanent dual send path. **Implemented
  2026-12-21 (contract only):** the actor matrix, current link, OHTTP split,
  `NYX-SS1` layout, limits, error codes, cutover removals and residual are in
  the 8A contract above and in `docs/03` §3.7.1, `docs/28` §28.12 and
  `docs/37` §37.3.2. Code starts at 8B.
- [x] **8B — Sender assertion and sealed envelope.** Add
  `packages/shared/src/sealedSender.ts` (versioned `NYX-SS1` encoder/decoder)
  and a client module in `web/src/lib/` using existing worker primitives.
  Inner payload: sender account id, device/identity key, ML-DSA-65 signature
  over conversation id + kind + recipient handle + ciphertext + bucket,
  sender's existing group envelope for groups, and the existing E2EE
  `content`.
  Recipient verifies the signature and KT pin (`peerIdentityTrust` /
  `ktBundleProofV2`); unknown/unverifiable sender is deferred and retried,
  never trusted. Reject wrong recipient, tampered header, future bucket,
  replay, oversized payload. Add test vectors and a parser fuzz target
  (`web/src/lib/fuzzParsers.ts` + hostile tests). **Implemented 2026-12-21:**
  `packages/shared/src/sealedSender.ts` (outer/inner codec, assertion
  transcript/sign/verify, bucket freshness, replay tag, 32 KiB control limit),
  `web/src/lib/sealedSender.ts` (worker-backed create/open, handle check,
  bucket/replay checks, fail-closed KT trust), frozen vectors + hostile tests
  in `web/src/lib/__tests__/sealedSender.test.ts`, and `parseSealedSenderOuter` /
  `parseSealedSenderInner` fuzz targets. The control-item limit was raised from
  8 KiB to 32 KiB because the minimum signed inner envelope is already about
  10 KiB; 8C uses the corrected 32 KiB limit.
- [x] **8C — Generalize the mailbox to message delivery.** Extend/replace
  `GroupMailboxItem` with an opaque item table (`recipientTag`, `kind`,
  `payload`, `createdAtBucket`, `expiresAt`, `seq`; no `conversationId`,
  `senderId`, or `userId`). Add OHTTP-allowlisted batched
  `POST /api/mailbox/post` and `POST /api/mailbox/pull` (recipient handles in
  the body, no group/conversation id in the path), with the 8A body/item
  limits (32 KiB control item, 128 KiB `MESSAGE` item, 32 items/post),
  `withToken: false`, and per-tag rate limits. Strip `x-nyx-ohttp-client-tag` before the API on sealed routes;
  enforce IP rate limits at the relay, not by a stable tag the API can log.
  Posting requires a valid `ppProof` on the sealed path; re-scope send proofs
  from `conversationId`/epoch to the opaque recipient handle/epoch so
  redemption needs no conversation id (replay and idempotency stay
  handle-scoped). Key envelopes move to the same table and route. Rewrite
  the client send path (`web/src/store/message.ts`) and remove
  `targetRecipients`/`targetDeliveryTokens`/`senderPseudonym` from the sealed
  outer request. Stop creating sender-attributed chat rows on write;
  server-retained history becomes opaque mailbox retention, and encrypted
  local SQLite is the source of truth for older history. Receipts/view-once
  move to the same recipient tags.
  **Implemented 2026-12-22:** `MailboxItem`, `/api/mailbox/post|pull`, OHTTP
  allowlist/body limits, sealed-route relay-tag stripping, per-tag rate limits,
  handle-scoped Privacy Pass send proofs, client `web/src/lib/mailbox.ts`, and
  group key-envelope move. The client send path (`web/src/store/message.ts`,
  `web/src/lib/mailboxDelivery.ts`) seals each message to recipient tags and
  removes `targetRecipients`/`targetDeliveryTokens`/`senderPseudonym` from
  `MessageSendPayload` and the old POST `/api/messages` writer. Receipts and
  view-once opens are sealed `RECEIPT`/`VIEW_ONCE` mailbox items. The old
  sender-attributed HTTP message, receipt, view-once and delete routes were
  removed; `Message` rows are no longer written by chat sends.
  **Cutover completed 2026-12-22:** Prisma drops `Message`, `ReceiptBatch` and
  `MessageType`; the old `GET /api/messages/:id` history and receipt/ack routes
  and client calls are gone. Local encrypted SQLite history is the sole source
  for older history, and mailbox items are the only server-retained chat path
  (credentials + content-free push wake-up included).
- [x] **8D — Unlink IP from account on messaging.** Add a message receive
  path that uses OHTTP pull first (works without a live account socket);
  push is a content-free wake-up only. RFC 9458 is for discrete
  request/response: do not tunnel WebTransport/WebSocket through OHTTP.
  Replace the account JWT/transport ticket for message delivery with an
  opaque delivery capability (random capability hash → mailbox channel, no
  `userId`), issued over OHTTP and rotated per session/epoch;
  single-active-device and ban checks stay at capability issuance/rotation,
  not by resolving the account at delivery time. If low-latency WebTransport
  is kept, place it behind a separate MASQUE/CONNECT-UDP or TLS-proxy trust
  domain without an account JWT; the proxy still sees client IP and timing,
  and the API sees proxy egress IP, so document it as non-collusion, not
  no-trace. If the capability is deferred, keep WebTransport for
  calls/presence only and document that it remains account-bound. Add tests
  that sealed send/pull never call `/api/auth/transport-ticket`, never carry
  `Authorization`/cookies, never forward the stable relay IP tag to the API,
  and do not call `sendJsonToUser`/`sendPushNotifications` with `userId` or
  `conversationId` from the sealed path.
  **Implemented 2026-12-22:** sealed post/pull use OHTTP with
  `withToken: false`, direct anonymous fetch only when OHTTP is disabled, no
  auth/cookies, no transport-ticket calls, and the gateway strips
  `x-nyx-ohttp-client-tag` on sealed routes. `pollOwnMailboxOnce` pulls messages,
  key envelopes, receipts and view-once opens over OHTTP without a live account
  socket; the sealed route has no `sendJsonToUser`/push call. Opaque
  `MailboxCredential` issuance/rotation is live over OHTTP (`POST
  /api/mailbox/credential`): random token per tag/epoch, server stores only
  `tokenHash`, `tag`, `epoch`, `expiry` and optional sealed push subscription
  (no `userId`/FK on the row); pull requires a valid credential per requested
  tag and reissue revokes the previous token. Credential issuance now accepts
  only a derived `grantToken` backed by `MailboxGrant` (token hash, expiry;
  no tag, epoch, account or conversation columns; 24 h TTL). Direct 1:1 tags
  derive from the shared initial session seed, handles rotate per UTC day,
  anonymous `POST /api/mailbox/grant` renews with only the grant token, pulls
  require the live grant (deleted on ban/logout-all/kick/leave/purge), and
  clients batch current+retained handles with sealed `COVER` items. The
  offline-invite bootstrap handoff moved to anonymous OHTTP
  `POST /api/groups/invites/claim` with a device-key claim tag and ML-DSA-65
  proof of possession (no JWT, no account lookup at claim time); the API still
  sees the pseudonymous claim tag/public key, which remains the limited claim
  residual. Push wake-up is content-free
  (`MAILBOX_WAKEUP_PAYLOAD`) and is disabled by `MAILBOX_PUSH_WAKEUP=off` or
  `PRIVACY_STRICT_MODE=1`. The non-collusion proxy boundary and low-latency
  WebTransport capability remain deferred to 8E; WebTransport stays
  account-bound for calls/presence.
- [x] **8E — Reduce recipient/timing/membership linkability.** Derive
  recipient handles from the member delivery token + epoch + domain
  separation (never a raw or static tag); add batched pulls across handles,
  cover items, bucket writes, and keep release jitter. Split sealed mailbox
  credentials from account membership: a `MailboxCredential` row stores only
  token hash, epoch, expiry and tag, with no `userId`, no FK and no join path
  to `User`; group admin/kick/rotate use capability hash + epoch. Keep
  account-scoped rows only where a product feature (login, settings, keys,
  admin capability) needs them; move 1:1 block/message-request enforcement
  to client-side filtering plus report-reveal, or a separate abuse table that
  cannot be joined to mailbox rows. Define account-delete/logout-all
  revocation: client submits its local token list, or rely on short TTL +
  epoch; record the trade-off. Make at-rest, Redis, gateway and API access
  logs content-free for sealed routes. Do not add zkgroup-style membership
  credentials; keep that rejected under §45.2.1 and 8I.
  **Implemented 2026-12-23 (8E core):** direct 1:1 mailbox tokens derive from
  the shared initial session seed sealed per device via `SessionKey` (not
  `conversationId+userId`); tags are `HMAC(grantToken, "nyx-mailbox-v2:<UTC day
  epoch>")` with 3 retained handles; `MailboxGrant` stores only hash/expiry;
  anonymous `POST /api/mailbox/grant` renews without member token/account
  lookup; pulls supply credential+grantToken and check the live grant row;
  ban/logout-all/kick/leave/group-purge delete grants immediately; client
  batches current+2 previous handles (up to 32 tags/pull) and sends sealed
  `COVER` mailbox items. Expired grants/credentials are cleaned by
  `jobs/cleanup.ts`. Residuals: the API still sees the pseudonymous claim
  tag/public key at invite claim time; push timing and account-bound
  calls/presence/typing remain open.
  Schema change requires `prisma db push` (not run in this workspace).
- [x] **8F — Anti-abuse without sender identity.** Require Privacy Pass
  send proofs on sealed send; quota by rotated handle + relay-side IP limit;
  block rotates the recipient handle. Add recipient-side block/report and a
  report-reveal flow where the recipient can present the sender assertion so
  the server can act on abuse without seeing it for normal messages. Current
  Privacy Pass issuance is authenticated directly with member/group tokens,
  and the server stores commitments; with a token-only credential the server
  still has no account mapping, but a server that logs requests could still
  correlate. First test whether the token-only `MailboxCredential` split plus
  OHTTP issuance is enough. If issuance linkability remains and the Tier B
  exception passes §45.2.1, a standard Blind RSA (RFC 9474) / Privacy Pass
  (RFC 9578) pilot is allowed under 8I: dedicated short-lived rotating key,
  separate suite/flag, no silent fallback, explicit "not quantum-safe" label,
  and a threat model that limits the quantum impact to quota/token forgery or
  spam. If the exception is not approved, keep the current random token +
  commitment and document the linkability limit. Keep the send proof
  always required on sealed send.
  **Implemented 2026-12-23:** `POST /api/mailbox/post` always requires a
  handle+epoch Privacy Pass proof (no `PP_SEND_REQUIRED` toggle), applies a
  per-handle daily quota (`MAILBOX_POST_DAILY_QUOTA`, 300/day) beside the
  per-minute tag limit, and the OHTTP relay keeps its per-IP rate limit.
  Blocking a peer rotates the blocker's own receive handle in every direct
  and group chat with that peer (`web/src/lib/mailboxRotation.ts`,
  `directMailbox.ts`, `groupMailboxRotation.ts`). Group rotation keeps the
  creator-issued membership token for auth, updates only the member's
  `mailboxGrantHash` through `POST /:id/membership-token`, stores the new
  handle in a sealed local override, and delivers it to every other member
  through sealed `COVER` mailbox control items (the blocked peer is skipped).
  Offline members receive the control item on their next pull, so the rotation
  does not depend on realtime broadcast; if the handoff post fails, the handle
  and grant hash roll back. Control posts are chunked at the 32-item mailbox
  limit (a 500-member group needs at most 16 posts; the 30/min per-handle post
  limit is the operational ceiling), and a later-chunk failure sends a
  `token:null` correction to already-notified chunks before rethrowing.
  Group metadata updates (edit/avatar/role/owner-transfer/rotation) also post a
  small sealed `META` trigger to every current member except the sender, so
  offline members fetch the latest signed metadata on their next pull instead
  of keeping the old handle; fetches retry while the app runs and app reload
  also syncs membership metadata. Removed/kicked members and revoked grants are
  not notified, and notices expire after 7 days. Unblocking clears the override
  and sends the same sealed control item to every member. Recipients can block a sealed sender from
  a direct message. Issuance remains authenticated by member/group tokens with
  commitment storage; a server that logs requests can still correlate
  issuance, so the Blind RSA/VOPRF pilot stays unapproved under 8I and the
  token-only linkability limit is documented.
- [x] **8G — Cutover, tests, and docs.** Delete the old outer message path
  and dual fields after parity tests; update `docs/03`, `docs/10`, `docs/12`,
  `docs/28`, `docs/37`, `docs/44`, `docs/45` and `STATUS.md` (only checked
  facts). Add E2E with two accounts through OHTTP mailbox (gateway-down
  fails closed, relay sees no plaintext, DB row has no sender/recipient
  account/conversation, API receives no stable relay IP tag), group epoch
  rotation with sealed messages, and a schema guard that sealed tables have
  no account columns and no join to `User`.   External crypto review packet
  (`docs/36`) adds `NYX-SS1`, sender assertion, mailbox credential split and
  OHTTP tag handling.
  **Implemented 2026-12-22:** old `GroupMailboxItem` table and
  `/api/groups/:id/mailbox[/pull]` routes are deleted; POST `/api/messages`,
  view-once-opened, receipts and DELETE routes are removed; OHTTP allowlist
  drops POST message/receipt/view-once; client sends through the sealed
  mailbox. `Message`, `ReceiptBatch` and `MessageType` are dropped from the
  schema; GET history/ack and client `payloadAck` are removed; local encrypted
  SQLite is the sole older-history source. Audit scripts, dump audit targets,
  E2E/docs and STATUS are updated for the cutover; the live DB still needs
  `prisma db push` on deploy (not run in this workspace).
- [x] **8H — Decision gate: metadata-private delivery (closed 2026-12-25: non-goal).**
  The product goal stays metadata-minimizing delivery, not full no-graph/no-trace.
  Options rejected: (a) extending two-server XOR-PIR (`docs/42`) to mailbox reads
  hides reads only, leaves write targets visible and needs independent operators;
  (b) ORAM/TEE (Signal ORAM is enclave contact discovery); (c) mixnet (Nym/Loopix/
  Groove hides network IP/timing, but destination still sees application
  account/recipient and call latency rises to seconds with cover traffic);
  (d) MASQUE/TLS proxy hides IP from API only under proxy non-collusion and still
  leaks timing. Existing residuals stay documented; §45.6 stays in force.
- [x] **8I — Tier B exception gate and credential decision.** Update
  `scripts/check-pq-only.mjs` and `scripts/pq-only-exceptions.json` to the
  §45.2.1 policy: allowlist exact file + symbol with `tier`, `rationale`,
  `owner`, `reviewBy` (ISO date), `threatModel`, and `removalGate`; reject
  unlisted symbols, missing metadata, stale entries, and expired `reviewBy`;
  make `--write` unable to bypass the allowlist. Add a self-test covering
  valid Tier B acceptance, missing owner/review date/threat model, expired
  review, unknown symbol, and Tier A rejection. Update `docs/36` and
  `README.md` claims from "no classical" to the Tier A/B boundary without
  giving Tier B any quantum-resistance claim. Run the Tier B pilot only if
  8F proves the simpler token-only design is insufficient; otherwise keep
  the allowlist empty and record why. No zkgroup or other classical
  membership credential is approved by this item. **Implemented 2026-12-21:**
  the gate uses the allowlist and self-test, the baseline `--write` shortcut is
  removed, and `docs/36`/`README.md` state the Tier A/B boundary. The allowlist
  stays empty; the Tier B pilot is not approved because 8F has not yet proved
  the token-only design insufficient.

**Residuals that stay open after Phase 8.**

- Full recipient blindness and traffic-analysis resistance still need
  private retrieval (PIR/ORAM) or a mixnet; both remain outside the current
  non-goal. Phase 8 hides the sender account on send and at rest, reduces
  recipient/timing linkability, and hides IP from the API through OHTTP; it
  does not make the server oblivious to recipient handle, relay IP or coarse
  timing.
- `docs/42` XOR-PIR is not a ready live-mailbox solution: records max 16 KB,
  dirty snapshots rebuild every ~3 min (daily 04:15 full), and PIR hides only
  which slot is read, not who writes to it; both servers are currently NYX,
  so the non-collusion assumption is weak until another operator runs one.
  Mixnet designs hide network IP/timing but destination software still sees
  account/recipient unless the app also hides them; measured costs (Groove
  ~32 s latency, ~100 MB/month, +50 mW; Loopix seconds plus cover traffic)
  make them incompatible with NYX realtime calls and default UX.
- Signal's own sealed sender is not no-trace: recipient/timestamp remain
  visible to the chat server, multi-recipient envelopes resolve every
  recipient account server-side, and a 2026 source audit reports operational
  leaks (request logs, push timestamps, weekly account-naming connection on
  iOS). Copying Signal cannot reach the NYX no-graph/no-trace goal.
- OHTTP guarantees hold only if relay and gateway do not collude (RFC 9458).
  Sealed mailbox routes strip the stable HMAC(IP) relay tag at the gateway;
  non-sealed OHTTP routes still forward it for rate limiting, so requests to
  those routes from one IP remain linkable even when the raw IP is hidden.
- Calls, presence/typing and push wake-up still need account/device routing
  and therefore can bind IP to account or reveal recipient device to the
  push service; mark them clearly and keep message delivery independent.
- A malicious server can still log Privacy Pass issuance (not blind), open
  sealed at-rest `userId` values with its key, and correlate timing; these
  are explicit limits until a blind credential and private membership design
  are decided. No standardized/deployed PQ Privacy Pass exists; classical
  Blind RSA/VOPRF is allowed only as a Tier B exception under §45.2.1 and
  8I, after the simpler token-only design is checked.
- Mixnet/ORAM, multi-device sync, and Signal libsignal/zkgroup code stay
  rejected; no Signal source is copied in Phase 8. A PQ private-group design
  (2026/453) is research only and would be needed before zkgroup-style
  membership credentials could be reconsidered; zkgroup has no concrete
  requirement yet and would need a Tier B exception.

**Research references (checked 2026-12-21).**

- Signal sealed sender: <https://signal.org/blog/sealed-sender/> and local
  `~/signal/Signal-Server/.../MessageController.java`,
  `.../auth/CertificateGenerator.java`,
  `~/signal/libsignal/rust/protocol/src/sealed_sender.rs`.
- Signal Private Group System: <https://signal.org/blog/signal-private-group-system/>;
  CCS 2020 paper <https://dl.acm.org/doi/10.1145/3372297.3417887>; PQ proposal
  <https://eprint.iacr.org/2026/453>.
- Signal Privacy Pass usage (content-proxy tokens): local
  `~/signal/Signal-Server/.../auth/PrivacyPassIssuerClient.java` and
  `.../grpc/CredentialsGrpcService.java`.
- OHTTP: RFC 9458 <https://www.rfc-editor.org/rfc/rfc9458.html>; IETF OHTTP WG
  <https://datatracker.ietf.org/wg/ohttp/about/>. Privacy Pass: RFC 9576
  <https://www.rfc-editor.org/rfc/rfc9576.html>, RFC 9578
  <https://www.rfc-editor.org/rfc/rfc9578.html>, Blind RSA RFC 9474
  <https://www.rfc-editor.org/rfc/rfc9474.html>.
- Signal TLS Proxy: <https://signal.org/blog/proxy-please/>; MASQUE RFC 9298
  <https://www.rfc-editor.org/rfc/rfc9298.html>; Cloudflare Privacy Proxy
  <https://developers.cloudflare.com/privacy-proxy/concepts/how-it-works>.
- Metadata-protecting communication SoK (PoPETS 2024):
  <https://petsymposium.org/popets/2024/popets-2024-0030.pdf>; Nym messaging
  threat model: <https://nym.com/docs/network/threat-model/examples/messaging>;
  Loopix: <https://www.usenix.org/system/files/conference/usenixsecurity17/sec17-piotrowska.pdf>;
  Groove: <https://www.usenix.org/system/files/osdi22-barman.pdf>; Express:
  <https://www.usenix.org/system/files/sec21-eskandarian.pdf>; Signal ORAM:
  <https://signal.org/blog/building-faster-oram>.
- Signal sealed sender limits: NDSS 2021 "Improving Signal's Sealed Sender"
  <https://www.ndss-symposium.org/wp-content/uploads/ndss2021_1C-4_24180_paper.pdf>;
  source-code metadata study (2026-12-12):
  <https://opencryptology.org/2026/3262/text>.
- PQC survey noting no deployed PQC Privacy Pass: PQC SA D1.1 (2025-11-30)
  <https://pqcsa.eu/deliverables/d1-1-survey-pqc.pdf>; privately verifiable
  Privacy Pass analysis <https://eprint.iacr.org/2025/1847>.

### 45.5.1 Measures of done

- G1: no token-scoped message/read/receipt/metadata call leaves the client
  without an OHTTP envelope when the flag is on; gateway-down E2E fails.
- G2: uploaded video/WebP and filenames carry no metadata or bidi controls.
- G3: two independent auditors configured; residual VRF-less index stated.
- G4: scheduled proof jobs green and blocking.
- G5/G6: search beyond 20k messages from encrypted SQLite; backup round-trips
  attachments. Phase 4 implemented: FTS5 trigram search is unbounded by the
  old in-memory cap and `.nyxbak` round-trips attachments with strict
  validation and sample verification (unit tests + drill synthetic fixture).
- G7: production profile reports each privacy flag `active`, not just set.
  Phase 6: `/settings/privacy` shows `active` only with fresh round-trip
  evidence (`ohttp`, `search` PIR+OPRF, `e2ee`, `ratchet`, and `kt` once
  monitored); production profile flags/guards are enforced in `deploy.yml`;
  local sim stack reports all flags on; production operator verification steps
  are in `docs/10` §10.19.
- G9: `supply-chain.yml` green on all six locks (CI run 50783908709 passed all
  six; actions pinned to full SHAs).
- G10: `docs/36` refreshed, `docs/audit/README.md` tracker exists, findings
  closed only with re-executable evidence; sending/scheduling review is an
  operator step.
- G11: sealed send/read leaves no sender account in the request, row, log or
  relay; the recipient verifies the sender assertion against KT; recipient
  handles rotate per epoch; message delivery works over OHTTP without an
  account JWT; old outer fields are deleted. Phases 8A–8G and 8I are
  implemented; the 8H metadata-private delivery decision gate is closed as a
  non-goal (2026-12-25).
- Policy: Tier A has zero unlisted classical-only symbols; every Tier B
  entry names file/symbol with `rationale`, `owner`, `reviewBy`,
  `threatModel`, and `removalGate`, and no entry is expired (8I).

## 45.6 Non-goals (permanent unless a written decision changes them)

Multi-device/device linking history sync; hosted or scheduled automatic backup,
SVR, TEE; phone numbers and SGX contact discovery; account-bound sender
certificates; full zkgroup/pairing integration (Tier B exceptions stay
primitive-scoped under §45.2.1); RingRTC, call links, multi-party SFU or blinded
call signaling; protobuf/gRPC rewrite or third-party protocol clients; crypto
payment rails; onion/mixnet, ORAM/TEE and 8H metadata-private delivery;
native mobile apps while the PWA remains the mobile client; splitting
`crypto.worker.ts` or the message pipeline.

## 45.7 Reference map for deleted documents

`CHANGELOG.md` keeps historical mentions of `docs/27`, `docs/29`, `docs/30`,
`docs/35`, `docs/43`; resolve them through this table.

| Deleted source | Live source now |
|---|---|
| `docs/27` (upgrade plan) | topology `docs/10` §10.1; observability `docs/10` §10.12 |
| `docs/29` (Signal parity) | open gaps §45.3–§45.4; decisions §45.2; non-goals §45.6 |
| `docs/30` §30.1 (Signal pins / vendor rules) | `NOTICE` |
| `docs/30` §30.2 (dependency pins) | `NOTICE` |
| `docs/30` §30.5 (KT) | `docs/32`, `docs/34` |
| `docs/30` §30.6/§30.18 (multi-device / native) | §45.6 |
| `docs/30` §30.7 (backup) | `docs/31` |
| `docs/30` §30.8 (SPQR) | `docs/33`, §45.4 G4 |
| `docs/30` §30.9 (calls/TURN) | `docs/10` §10.6, `docs/12` |
| `docs/30` §30.10 (local storage/search) | `docs/05`, §45.4 G5 |
| `docs/30` §30.11 (engineering, fuzz, oracle) | `docs/11`, `docs/41` |
| `docs/30` §30.12 (anti-abuse) | `docs/10`, `docs/41` |
| `docs/30` §30.20 (progress) | §45.3, `docs/41` |
| `docs/35` §35.7 (KT fork) | `NOTICE` §2 |
| `docs/35` §35.11 (PIR/BRaccoon research) | §45.3, `docs/42`, `docs/37` |
| `docs/35` Phase 3 (OHTTP/cover traffic) | `docs/04`, `docs/45` §45.2.4 |
| `docs/35` Phase 4 (search identity/OPRF) | `docs/14`, `docs/42` |
| `docs/43` §43.1 (postulates) | §45.1 |
| `docs/43` §43.3 (removed code inventory) | `docs/38`; history in git |
| `docs/43` §43.4 (crypto audit, Blind RSA) | §45.2.1–§45.2.2, `docs/04` |
| `docs/43` §43.6 (topology) | `docs/10` §10.1/§10.1.1; limits §45.3.3 |
| `docs/43` §43.7 (open items) | §45.3.2 |
| `docs/43` §43.11 (SQLite-WASM) | `web/src/lib/storage/`, `docs/09` |
| `docs/43` §43.12 (technology decisions) | §45.2.4 |
| `docs/43` §43.14 (success measures) | §45.5.1 |
| `docs/43` §43.15 (half features / default-off) | §45.3.2, `docs/10` §10.18–§10.19 |
| `docs/43` §43.16 (metadata audit) | `docs/28`, `docs/37` |
| `docs/43` §43.17 (tenant removal) | done; `docs/20` |
