# 45 — Open Gap Closure Plan (post Signal audit)

Status: **active** (2026-12-19; Phases 1–7 verified 2026-12-21). Replaces `docs/27`, `docs/29`, `docs/30`,
`docs/35`, and `docs/43`. Those documents were deleted because their plans are
implemented, cancelled as non-goal, or absorbed here. The surviving policy is
`docs/38` (one version, no legacy readers); this document owns the
single-version postulates (§45.1), the standing decisions (§45.2), and every
still-open item (§45.3, §45.4).

Repo facts below were verified against the working tree on 2026-12-21
(`HEAD` `de625ea0`; the phase work landed in `7e8e065a`). A claim that is not
verified is marked as such.

---

## 45.1 Single-version postulates

1. **One version.** One local data version, one protocol format version, one
   at-rest format. No legacy readers, no dual writers, no migration.
2. **Infra is not limited.** Host count and service separation follow security
   needs, not a former 1 core / 8 GB VPS.
3. **Classical-only is not maintained.** Crypto stays hybrid or pure PQ as
   already decided (§45.2.1). Classic-only remainders are replaced, not kept.
4. **"Frozen" is no excuse.** What is preserved are properties, not bytes: no
   plaintext on the server, no identity on transport, uniform padding,
   fail-closed verification.
5. **Old local data may be lost.** Pre-launch has no users to migrate.
6. **Tests lock invariants, not coincidences.** Removed behaviour is rewritten
   to a new invariant, never weakened or deleted without replacement.
7. **Completed plan documents are deleted**, not kept as tombstones. Old
   references resolve through the map in §45.7.

## 45.2 Standing decisions

### 45.2.1 Crypto policy (confirmed unchanged, 2026-12-19)

No new classical primitives on the crypto path. X-Wing KEM, ML-DSA-65
signatures, SPQR braid ratchet, ML-DSA-65 KT. OHTTP is dual-suite (X-Wing via
`Accept: application/ohttp-keys+xwing`, P-256 kept for the legacy collection
until clients do X-Wing). Privacy Pass is a random 256-bit token plus
commitment, not Blind RSA. The `check-pq-only` gate stays.

### 45.2.2 Crypto audit state

Blind RSA removed and replaced (random token + commit). Classic device identity
removed: one device identity is X-Wing + ML-DSA-65 only. Queue `check-pq-only`
baseline is empty of new Tier A symbols.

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
- **Backups:** framed `NYXB` v1, manual via recovery phrase; no hosted
  backup/SVR/TEE. Since Phase 4 the archive also carries OPFS attachments and
  their sealed media keys (§31.6e).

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
| 2 | SPQR proofs in CI | Proofs exist in `vendor/signal/spqr/proofs/`; no workflow runs ProVerif or hax | §45.4 |
| 3 | KT interop `cmd/kt-client` | Ported to v2 as `server/kt-query/cmd/nyx-kt-client-v2` + `clientv2/`; fixture `search-upstream-client` verified by WASM (`keyTransparencyV2.test.ts`); production use of the upstream v1 binary remains impossible (v1 gRPC/VRF) | `docs/34` §34.6 |
| 4 | Second independent KT auditor | Java fork `server/kt-auditor-java-v2` on separate host `auditor-java` (`10.44.0.7`) + Go port on `pir-b-ops`; client supports/requires `auditorKeys` heads; sim verifies both accepted. Production host install manual; no Java metrics exporter yet | §45.4, `docs/34` §34.8 |
| 5 | PIR at scale | Code and sharding exist; `PIR_ENABLED` off by default; no current production-scale figures | `docs/42`, §45.4 |
| 6 | ASN/NAT false positives | Heuristics exist; no field data (blocked pre-launch: no live traffic). Shadow-mode procedure + PromQL baseline queries documented in `docs/10` §10.16; 14-day shadow baseline required before `on` | `docs/10` §10.16, `docs/41` §41.9 |
| 7 | Native mobile client | Web-only PWA; push/background not guaranteed on mobile | §45.6 |
| 8 | Calls parity | WebRTC + relay token + coturn done; no RingRTC, call links, SFU-less multi-party, blinded signaling | §45.6 |
| 9 | Protocol/ecosystem | Custom binary opcodes + TS client vs protobuf/gRPC; no third-party clients | §45.6 |
| 10 | Production-scale evidence | Fresh local 2026-12-20 PIR/OHTTP latency numbers published (`docs/41` §41.9, `docs/42`); k6 1×/5× and 5-host topology not rerun (no separate load generator; local host saturated). 5× load test failed by host saturation, not auth; existing numbers remain in `docs/44` §44.16.7 | `docs/41` §41.9, `docs/42`, `docs/44` §44.16.7 |
| 11 | Scheduled/automatic backup | Manual `.nyxbak` only | §45.6 |
| 12 | MLS | Postponed until PQ ciphersuite | `docs/26` §26.8.2 |
| 13 | Features active in code but off by default | KT read/write, OHTTP server, PIR/OPRF, push VAPID, client-version gate, abuse guard, `PP_SYNC_REQUIRED`, `PP_SEND_REQUIRED`, group jitter | `docs/10` §10.18–§10.19, §45.4 |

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
| G1 | P0 | **OHTTP did not cover message send/read/receipts.** Implemented in Phase 1: the allowlist now covers the token-scoped message/receipt/ack/view-once/metadata/presence routes and every `conversationFetch` call site passes `viaOhttp: true` (guarded by a unit test); gateway-down E2E is in `ohttp.spec.ts`. Residual: the JWT-authenticated socket/WebTransport still binds IP to account while online. Latency re-measurement still needs a running sim stack. | Phase 1 (implemented; latency pending) |
| G2 | P0 | **Video and documents were uploaded raw.** Implemented in Phase 2: `mediaSanitizer.ts` uses the vendored `mp4san`/`webpsan` WASM module for MP4/WebP and strips PDF/OOXML/ODF metadata; `fileUtils.ts` strips bidi/control characters from display filenames. Legacy Office/RTF documents are rejected rather than uploaded raw. Residual: the PDF (regex) and OOXML/ODF (ZIP rewriter) sanitizers are hand-written JavaScript parsers, not Signal-grade; dedicated fuzz targets (`sanitizePdfDocument`, `sanitizeZipDocument`) and hostile-structure tests were added, and external review is still required. | Phase 2 (done; custom parsers unreviewed) |
| G3 | P0 | **KT v2 has no VRF.** `packages/keytrans-v2/src/index.rs` derives the index as `SHA-256("nyx-kt-v2-index" || search_key)`. That is an intentional PQ-only trade-off; the residual is now stated in `docs/32` and `docs/34` §34.8 (a party holding `search_key` can compute log indexes and watch entries without the log service). Phase 3 added: explicit fail-open policy next to `checkLog` (verdicts `unavailable`, `unverifiable`, `unknown-subject` are recorded on the pin and remain non-blocking; only `mismatch` blocks), verifier tests for two auditors / missing head / stale (>7 days) head, optional second auditor key in `nyx-kt-v2-init` (`-add-second-auditor` for existing configs), and a written decision not to add PIR/OPRF lookup now (docs/34 §34.8). Follow-up (2026-12-20): forked upstream Java auditor `server/kt-auditor-java-v2` (ML-DSA-65 v2, own protobuf state) on separate host `auditor-java` (`10.44.0.7`, ops unit + env template); ported upstream `cmd/kt-client` to v2 (`nyx-kt-client-v2`) with WASM fixture `search-upstream-client`; sim stack now has seven hosts and `smoke.sh` verifies both distinct auditors' heads are accepted. Residual: production install of the Java unit is manual (not shipped by `deploy.yml`); Java auditor has no Prometheus metrics exporter yet. | Phase 3 (done in code + sim; production host install manual) |
| G4 | P1 | **SPQR proofs are not run in CI.** Fixed in Phase 5 (2026-12-20): `.github/workflows/proofs.yml` runs weekly + `workflow_dispatch` ProVerif 2.05 on the handwritten models, hax 0.5.0 extracted ProVerif with `PROVERIF_LIBS`, and F* v2026.03.24 type-checking (x86_64 + arm64 GF16), pinned to upstream action/tool versions; `vendor/signal/spqr/hax.py` is now vendored and listed in `scripts/vendor-signal.sh`/`NOTICE`. Proofs cover the crate, not NYX integration. First dispatched run (2026-12-21) passed the ProVerif models job and failed the hax jobs because vendored `hax.py` is mode `100644` (`./hax.py: Permission denied`, exit 126); workflow now invokes `python3 hax.py` (guard test `server/tests/proofsWorkflow.test.ts`). | Phase 5 (done; green rerun after push pending) |
| G5 | P1 | **Local search is in-memory and capped.** Fixed in Phase 4 (2026-12-20): schema v2 adds `messages_fts` (FTS5 `trigram` tokenizer, shadow tables in `main`) inside the encrypted SQLite database; `store/messageSearch.ts` syncs changed decrypted rows by fingerprint into FTS and queries it, with no 20,000-message default cap. Built-in `trigram` replaces the Signal tokenizer port (Unicode/case-fold/CJK substring parity with the old substring search). `searchIndex.ts` remains only as a parity/bench reference with no default cap. Tests: schema invariant, parity, wrong/no-key reopen (`ftsSearch.test.ts`, `ftsEncryption.test.ts`). | Phase 4 (done) |
| G6 | P1 | **`.nyxbak` carries SQLite tables only.** Fixed in Phase 4 (2026-12-20): `mediaKeys` and `attachments` join `BACKUP_TABLE_FRAME_TYPE` (25 tables, frame type 8 `Attachment`), sealed under a key derived from the backup key, chunked at 4 MiB, capped at 500 MiB each, and strictly validated on restore (exact fields/types/ids/parts/digest, all media keys opened, sample blob SHA-256 + secretstream final tag). `client-restore-drill` seeds, exports, restores and re-exports two attachments byte-identically. Old clients reject frame type 8, so they cannot restore new archives until updated. Hosted backup/SVR/TEE stay rejected. | Phase 4 (done) |
| G7 | P1 | **PIR/OPRF/OHTTP are off in server defaults and PIR is off in client defaults.** `PIR_ENABLED` and `OHTTP_ENABLED` default off (`server/src/pir/config.ts:25`, `server/src/ohttp/config.ts:101`); `VITE_PIR_ENABLED` off, `VITE_OHTTP_ENABLED` on; PIR needs at least 2 servers. Enable order is OPRF → `oprfIndex` population → PIR → OHTTP. Fixed in Phase 6 (2026-12-20): the production profile in `deploy.yml` bakes `VITE_OHTTP_ENABLED=1`, `VITE_OHTTP_TOKEN_MODE=on`, `VITE_PIR_ENABLED=1`, `VITE_PIR_OPRF_ENABLED=1`, injects and asserts the two PIR secrets, and the VPS env guard requires `OHTTP_ENABLED=1`, `PIR_ENABLED=1`, `PIR_OPRF_ENABLED=1` plus OHTTP/PIR keys before restart; `/settings/privacy` reports `active` only after fresh round trips (not merely configured). Repo/self-host defaults stay off. Operator pre-deploy gates (production `oprf:readiness`, `test:e2e:pir`/`ohttp`, round-trip evidence, fresh mesh scale measurement) are documented in `docs/10` §10.19; local 2026-11-29 round trips are green, and the 2026-12-20 sim readiness run fails closed with `missing=1`. | Phase 6 (code/profile done; production operator gates pending) |
| G8 | P1 | **Conversation tokens are bearer without a per-sender quota.** Fixed in Phase 5 (2026-12-20): `server/src/utils/privacyPass.ts` adds a separate `'send'` scope with Redis nullifiers `pp:send-issued:<64-hex tag>` / `pp:send-spent:<64-hex tag>` (the HMAC tag covers conversation id, epoch, and commitment) and 24 h TTL; `POST /api/groups/pp/issue` accepts `scope: 'send'` with batches of up to 10 single-use proofs for the current epoch, and 1:1 conversations via the enrolled member token (no `groupState`); `POST /api/messages` accepts `ppProof` (one proof per send; replay and cross-epoch proofs rejected) and fails closed with `403 PP_PROOF_REQUIRED`/`PP_PROOF_SPENT` when `PP_SEND_REQUIRED=1`. A stored idempotent retry returns the message before proof redemption. Client stock is separate (`nyx_pp_send_tokens`): `PP_PROOF_REQUIRED`/`PP_PROOF_REJECTED` retry once with a fresh proof, while `PP_PROOF_SPENT` only removes the spent local proof and fails without spending another token. | Phase 5 (done) |
| G9 | P2 | **Supply chain and native fuzzing.** Fixed cargo-audit part in Phase 7 (2026-12-20): `.github/workflows/supply-chain.yml` runs weekly + on demand `cargo audit -D warnings` with `cargo-audit@0.23.0` on all six Cargo.lock files; non-vendored locks were refreshed with `cargo update`, WASM artifacts/manifest rebuilt, and only documented no-fix proc-macro IDs (`RUSTSEC-2026-0173`, `RUSTSEC-2024-0436`) plus known upstream IDs in the unmodified vendored `vendor/signal/spqr` lock are ignored. Local `cargo-audit 0.23.0` run passed all six; the dispatched CI run 50783908709 succeeded on all six locks, and third-party actions are now pinned to full commit SHAs (`server/tests/supplyChainWorkflow.test.ts`). Residual: native fuzzing still covers the sidecar framing only. | Phase 7 (cargo audit done; CI green) |
| G10 | P2 | **External audit not started.** `docs/36` was refreshed on 2026-12-20 and narrowed to NYX-specific surfaces (OHTTP message path, PIR/OPRF, Privacy Pass/conversation tokens, at-rest search/backup, media sanitization, KT v2 fork, SPQR); `docs/audit/README.md` was created as the engagement/findings tracker, with the findings table empty. The packet has not been sent and no reviewer is engaged (operator action, no external reviewer access from this workspace). | Phase 7 (packet refreshed + tracker; review not sent) |

### 45.4.1 Adopt / reject boundary

Adopt: OHTTP for message routes, `mp4san`/`webpsan` + filename sanitization,
second KT auditor implementation and auditor freshness, SPQR proof CI, FTS5 in
the encrypted SQLite (Phase 4 uses built-in `trigram`; the Signal tokenizer
was not ported because `trigram` already matches the old Unicode/CJK substring
behavior), attachment backup with derived media key, Privacy Pass send quotas,
`cargo audit` and native fuzzing.

Reject (do not propose again): SVR2/SVR3, hosted backup, TEE; multi-device,
provisioning, device-transfer, storage service; phone numbers, CDS SGX,
account-bound sender certificates; full zkgroup/pairing with classical
crypto; protobuf/gRPC rewrite; RingRTC native stack; onion/mixnet; SFU
multi-party; splitting `crypto.worker.ts`.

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
  `requireAuth` and stays out of the allowlist.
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
- [ ] Latency re-measured with `scripts/measure-ohttp-latency.mjs` — requires a
  running sim stack; `--self-test` passes, numbers still pending.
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
  install of `ops/systemd/nyx-kt-auditor-java-v2.*` on the new host is manual.
  Residual: Java auditor exposes no Prometheus `/metrics` yet.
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
  `POST /api/messages` accepts `ppProof` and stores issued/spent nullifiers as
  `pp:send-issued:<64-hex tag>` / `pp:send-spent:<64-hex tag>` (the HMAC tag
  binds conversation, epoch, and commitment; replay and cross-epoch proofs are
  rejected). Stored idempotent retries return the message before proof
  redemption; the client retries once on `PP_PROOF_REQUIRED`/`PP_PROOF_REJECTED`
  but not on `PP_PROOF_SPENT`; `PP_SEND_REQUIRED=1` fails closed.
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
  **Partially done (2026-12-20):** `docs/36` rewritten in English and refreshed
  after Phases 1–6; `docs/audit/README.md` tracker created with empty findings
  table. **Not sent and no reviewer engaged** (operator action).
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

## 45.6 Non-goals (permanent unless a written decision changes them)

Multi-device/device linking history sync; hosted backup, SVR, TEE; phone
numbers and SGX contact discovery; account-bound sender certificates;
zkgroup/pairing with classical crypto; RingRTC; protobuf/gRPC rewrite; crypto
payment rails; onion/mixnet; SFU multi-party; splitting `crypto.worker.ts` or
the message pipeline.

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
