# 36 — External Cryptography Review Packet (NYX-specific surfaces)

> **Status (2026-12-24): packet refreshed through Phase 8 (except the 8H
> decision gate); not sent; no review has been conducted.** This is material for
> an independent reviewer, not a claim that the system has been audited. Until
> the review is complete and findings are closed, NYX does not claim a
> production-audited cryptographic design. Findings tracking lives in
> `docs/audit/README.md`.

## 36.1 Review goals

Request an independent assessment of the NYX-specific cryptography and the
protocol glue around it, with focus on the surfaces that changed during the
privacy and PQ hardening work (Phases 1–8 in `docs/45`):

- OHTTP message path and token-scoped authorization;
- NYX-SS1 sealed sender over the opaque mailbox, rotating recipient handles,
  sender assertions, and mailbox credentials/grants;
- XOR-PIR two-server directory search and OPRF index derivation;
- Privacy Pass sync/send quotas and conversation-token authorization;
- at-rest sealing, encrypted search (SQLite FTS5 inside the encrypted DB), media
  sanitization, and attachment backup;
- KT v2 fork (ML-DSA-65 tree heads, SHA-256 index), verifier, monitor, and the
  Go/Java auditors;
- the shared Tier A PQ primitives (ML-DSA-65, X-Wing/ML-KEM, SPQR, group v4).

The reviewer does not need to audit the whole application. The boundaries are in
§36.2 and the residuals that limit claims are in §36.5.

Expected output: severity findings (Critical/High/Medium/Low) with `file:line`,
attack scenario, and impact, plus an explicit statement when a claim in §36.3
cannot be verified from this material.

## 36.2 Scope

**Included (Tier A and NYX-specific surfaces):**

| Area | Construction | Main files |
|---|---|---|
| Identity signature v2 | ML-DSA-65 (FIPS 204), domain-separated context per use | `packages/shared/src/mlDsa.ts`, `cryptoSuite.ts`, `web/src/workers/crypto.worker.ts` |
| Pre-key v2 bundle | ML-KEM (X-Wing) + ML-DSA-65 identity; signature over all bundle material | `packages/shared/src/pqBundle.ts`, `server/src/routes/keys.ts`, `server/src/utils/mlDsa.ts` |
| X3DH v2 | no standalone classical DH; X-Wing is the only KEM, ML-DSA authenticates | `packages/shared/src/pqHandshake.ts`, worker ops `x3dh_*` |
| Sealed box v2 | X-Wing + AEAD, one receiver | `packages/shared/src/pqSeal.ts` |
| Group messaging v4 | sender key + ML-DSA-65 signature over header and ciphertext | `packages/shared/src/groupEnvelope.ts`, `web/src/utils/crypto.ts` |
| Ratchet v2 | SPQR (ML-KEM braid), sealed state, v2 is the only wire version (v1 header removed per `docs/38`) | `web/src/lib/spqr*.ts`, `packages/spqr-wasm`, `vendor/signal/spqr` |
| KT v2 | ML-DSA-65 tree-head signatures, public SHA-256 index, verifier WASM, monitor/gossip, Go and Java auditors | `packages/keytrans-v2`, `server/kt-query`, `server/kt-auditor-java-v2`, `web/src/lib/ktMonitoring.ts`, `ktGossip.ts` |
| OHTTP message path | OHTTP (RFC 9458) with dual-suite HPKE: X-Wing (X25519 + ML-KEM-768) negotiated via `Accept: application/ohttp-keys+xwing`, plus legacy P-256 compatibility; allowlist for sealed mailbox and token-scoped routes; token mode; split relay process | `packages/shared/src/ohttp.ts`, `server/src/ohttp/*`, `web/src/lib/ohttpClient.ts`, `web/src/lib/coverTraffic.ts` |
| NYX-SS1 sealed sender | Outer `NYS1` binary envelope carrying handle/bucket + X-Wing `NYS2` sealed inner JSON; ML-DSA-65 sender assertion verified against KT; opaque `MailboxItem`/`MailboxCredential`/`MailboxGrant` rows with no sender/recipient account or conversation column; Privacy Pass handle/epoch send proofs; blocked-peer and group handle rotation via sealed `COVER` control items | `packages/shared/src/sealedSender.ts`, `web/src/lib/sealedSender.ts`, `web/src/lib/mailbox.ts`, `web/src/lib/mailboxDelivery.ts`, `server/src/routes/mailbox.ts`, `server/src/utils/mailbox*.ts`, `server/src/utils/privacyPass.ts` |
| PIR directory | XOR-PIR two servers + sharding (`xor-pir-v1`); record has `ix` and checksum; manifest signed with ML-DSA-65; client queries two shares through two OHTTP relays | `packages/shared/src/pir.ts`, `server/pir-sidecar/*`, `server/src/pir/*`, `server/src/routes/pir.ts`, `web/src/lib/pirManifest.ts`, `web/src/lib/pirClient.ts` |
| Conversation tokens + Privacy Pass | token-scoped send/read/receipt routes; sync and send proofs are single-use with Redis nullifiers and HMAC commitments | `server/src/utils/conversationAuth.ts`, `server/src/utils/privacyPass.ts`, `web/src/lib/privacyPass.ts` |
| At-rest and local data | XChaCha20-Poly1305 + `ENC1:`, Argon2id, domain-separated seeds; SQLite schema v2 with `messages_fts` FTS5 `trigram` inside the encrypted database; `.nyxbak` tables plus sealed media attachments | `web/src/lib/keychainDb.ts`, `web/src/lib/storage/*`, `web/src/lib/backup*.ts`, `web/src/workers/crypto.worker.ts` |
| Media upload | MP4/WebP sanitized with vendored `mp4san`/`webpsan` WASM; PDF/OOXML/ODF metadata stripped; display filenames stripped of bidi/control characters | `web/src/lib/mediaSanitizer.ts`, `packages/mediasan-wasm`, `web/src/lib/fileUtils.ts` |
| Supply chain | weekly `cargo audit -D warnings` for all six Cargo.lock files (`.github/workflows/supply-chain.yml`) | `docs/41` §41.9 |

**Out of scope (intentionally):**

- **Tier B — privacy/anti-abuse credentials and platform dependencies**, which
  are not quantum-safe: TLS/QUIC, WebRTC DTLS-SRTP, WebAuthn, Web Push VAPID,
  WebTransport certificate. A classical privacy/anti-abuse credential is allowed
  only through a time-limited allowlist exception (`rationale`, `owner`,
  `reviewBy`, `threatModel`, `removalGate`), must use separate short-lived keys,
  and must not weaken Tier A. The allowlist is empty as of 2026-12-21. This is a
  documented boundary, not a defect to “post-quantum” in this review, and Tier B
  gets no quantum-resistance claim.
- **Deployment topology and operations** (host separation, firewall, Prometheus
  rules, key custody runbooks) except where they change a cryptographic claim.
- **Removed concepts:** blind RSA and anonymous issuance were removed
  2026-10-23; BRaccoon/blind UOV is research with no production code. No Tier B
  exception is approved as of 2026-12-21; a Blind RSA/VOPRF pilot would need an
  allowlist entry and must not silently downgrade Tier A. KT v1 and legacy v1
  wire/read paths are retired (`docs/38`) and are not review targets.
- **Mobile native clients and MLS** — not implemented; see `docs/45` §45.6.

## 36.3 Requested claims to verify

1. **No classical-only path in Tier A.** X25519 appears only inside X-Wing as a
   hedge, not as a standalone DH; new data does not use
   `crypto_box_seal`/`crypto_sign_ed25519_*`. The PQ-only guard enforces this for
   the twelve tracked classical-only symbols; a Tier B entry is never accepted as
   Tier A and must carry all required metadata with an unexpired `reviewBy`.
2. **X3DH v2 binds the transcript.** Identity keys, signed pre-key, OTPK, and
   the ML-DSA signature enter key derivation with domain separation; unknown-key-share
   and key-substitution attempts fail.
3. **ML-DSA domain separation is adequate** across bundle, handshake, group,
   recovery, KT, and burner contexts; one signature cannot be replayed in another
   context.
4. **Sealed box v2 is safe for one recipient:** unique nonce, context-bound AAD,
   no ephemeral-key reuse.
5. **Group v4 binds header and ciphertext.** The signature covers header,
   ciphertext, and `senderKeyId`; sender-key distribution does not reveal sender
   identity; rotation/removal cuts off access to the new era.
6. **KT v2 fails closed.** Tree head is signed with ML-DSA; verifier rejects bad
   proofs; monitor does not persist unverified state; gossip detects split view;
   there is no silent downgrade to v1.
7. **SPQR session root comes from X3DH v2** and v2 is the only wire version.
8. **Conversation tokens and Privacy Pass bind context.** A send proof is
   single-use and bound to conversation, epoch, and commitment; retries do not
   double-spend; a stolen token cannot be replayed across conversations or epochs
   without detection.
9. **OHTTP exposes the minimum.** The relay sees no inner content or destination;
   the gateway sees no client IP (except through the ingress path); allowlisted
   token-scoped requests cannot be turned into arbitrary mutations; key pinning
   fails closed; OHTTP is enabled by the production profile. Sealed mailbox
   routes strip the stable relay IP tag at the gateway.
10. **NYX-SS1 binds sender, handle, content and bucket.** The recipient verifies
    the ML-DSA-65 sender assertion against its KT pin, rejects wrong-recipient,
    future-bucket, replay, tampered and oversized inputs, and defers unknown or
    unverified senders fail-closed. The server stores opaque mailbox rows with
    no sender/recipient account, conversation or `userId` join path, and mailbox
    credentials/grants carry only hashes, tags, epochs and expiry.
11. **PIR hides the searched index from one server.** Shares are uniform; records
    are authenticated with `ix` and checksum; manifests are ML-DSA-signed and
    compared across servers; rollback, desync, tamper, and one-server-down fail
    closed with no fallback to `/api/users/search`.
12. **At-rest and backup sealing.** `ENC1:` keys derive from a master seed with
    domain separation; DB content and `.nyxbak` frames (including attachment
    blobs and media keys) are sealed and authenticated; FTS5 tables live inside
    the encrypted SQLite database and reveal no plaintext to the server.
13. **Media sanitization is fail-closed.** Supported MP4/WebP are sanitized by WASM
    before upload; unsupported legacy formats are rejected rather than uploaded
    raw; filenames carry no bidi/control characters. Caveat: the PDF (regex) and
    OOXML/ODF (ZIP rewriter) document sanitizers are hand-written JavaScript, not
    upstream Signal code, and have not been externally reviewed; they have
    dedicated parser fuzz targets and fail closed on unsupported structures.

## 36.4 Re-executable evidence

| Evidence | Command | Coverage |
|---|---|---|
| KAT and official vectors | `cd server && pnpm exec tsx --test tests/cryptoKnownAnswer.test.ts tests/mlDsa.test.ts` | RFC vectors (X25519/Ed25519/BLAKE2b/ChaCha20), XChaCha cross-implementation, Argon2id RFC 9106, ML-DSA-65 ACVP, X-Wing draft-06 App. C |
| Cross-language oracle | `cd tools/dr-oracle && go run . -check` | X3DH v2, KEM, kdfChain, AEAD — independent Go implementation |
| Client interop vectors | `cd web && pnpm exec vitest run src/lib/__tests__/x3dhOracleVectors.test.ts src/lib/__tests__/x3dhOracleInterop.test.ts` | client consumes the same vectors |
| Group v4 | `cd web && pnpm exec vitest run src/lib/__tests__/groupV4Signature.test.ts` | ML-DSA signature over group envelope |
| OHTTP path | `cd server && pnpm exec tsx --test tests/ohttp.test.ts tests/ohttpRelay.test.ts tests/transitPrivacy.test.ts`; `cd web && pnpm exec vitest run src/lib/__tests__/ohttpClient.test.ts` | allowlist, token mode, relay/gateway boundary, client fail-closed |
| PIR | `cd server && pnpm exec tsx --test tests/pir.test.ts tests/pirShards.test.ts tests/pirSnapshotJob.test.ts tests/pirVectors.test.ts`; `cd web && pnpm exec vitest run src/lib/__tests__/pirClient.test.ts src/lib/__tests__/pirContract.test.ts`; `cd server/pir-sidecar && cargo test` | snapshot/epoch, sharding, cross-impl vectors, manifest signature, `PIR_DESYNC`/`PIR_TAMPERED`/`PIR_ROLLBACK`/`PIR_UNAVAILABLE`, no fallback |
| KT v2 | `cd server/kt-query && bash build.sh test`; `cd server/kt-auditor-java-v2 && ./build.sh test`; `cd server && pnpm exec tsx --test tests/keyTransparency.test.ts tests/ktQuery.test.ts`; `cd web && pnpm exec vitest run src/lib/__tests__/keyTransparencyV2.test.ts` | proof/read, log writes, verifier fail-closed, Go/Java auditor inputs and loopback metrics |
| NYX-SS1 sealed sender | `cd web && pnpm exec vitest run src/lib/__tests__/sealedSender.test.ts src/lib/__tests__/mailboxDelivery.test.ts src/lib/__tests__/mailboxRotation.test.ts src/lib/__tests__/groupMailboxRotation.test.ts src/lib/__tests__/privacyPass.test.ts`; `cd server && pnpm exec tsx --test tests/privacyPass.test.ts` | sender assertion/replay/bucket checks, sealed post/pull, rotation, handle-request retry, send proofs |
| Privacy Pass and conversation tokens | `cd server && pnpm exec tsx --test tests/privacyPass.test.ts tests/conversationAuth.test.ts tests/restSendIdempotency.test.ts tests/messageWriteAuthz.test.ts`; `cd web && pnpm exec vitest run src/lib/__tests__/privacyPass.test.ts` | send/sync quota, nullifiers, replay, retry behavior, route authorization |
| At-rest, media, backup | `cd server && pnpm exec tsx --test tests/atRestSecrets.test.ts tests/dumpAudit.test.ts`; `cd web && pnpm exec vitest run src/lib/__tests__/mediaSanitizer.test.ts src/lib/__tests__/backupRestore.test.ts src/lib/__tests__/backupAttachments.test.ts src/lib/storage/__tests__/ftsSearch.test.ts src/lib/storage/__tests__/ftsEncryption.test.ts`; `bash scripts/client-restore-drill.sh` | `ENC1:`, dump resistance, sanitizer vectors, sealed attachment backup/restore, FTS5 encryption boundary |
| SPQR proofs | `vendor/signal/spqr/proofs/` via `.github/workflows/proofs.yml` (weekly) | ProVerif, hax-extracted ProVerif, F* type-check; crate-level proofs, not NYX integration |
| PQ-only guard and self-test | `node scripts/check-pq-only.mjs --self-test && node scripts/check-pq-only.mjs` | rejects unlisted Tier A classical-only symbols; only exact file+symbol Tier B entries with `tier`, `rationale`, `owner`, `reviewBy`, `threatModel`, `removalGate` pass; missing, expired, unknown, or stale entries fail; `--write` cannot bypass the allowlist; allowlist empty 2026-12-21 |
| Supply chain | `.github/workflows/supply-chain.yml` (weekly); local `cargo audit -D warnings` with `cargo-audit 0.23.0` | six Cargo.lock files audited; exceptions are advisory IDs documented in the workflow |

Reviewers should run the commands themselves rather than accept a test count from
this document. Benchmarks (PIR latency/memory and OHTTP added latency) were
measured on 2026-12-20 on a shared local host and are published in `docs/41`
§41.9 and `docs/42`; they are not production-capacity figures.

## 36.5 Residuals that limit claims

- **Metadata is not removed by PQ.** Social graph, timing, volume, and online
  patterns remain. OHTTP and cover traffic reduce parts of them; the token-scoped
  path still leaves the JWT-authenticated socket/WebTransport session bound to
  IP while online.
- **PIR is in code and enabled by the production profile, but production-scale
  evidence is pending.** Both PIR servers are operated by NYX initially, so the
  two-server non-collusion assumption is an operator boundary, not an independent
  provider guarantee. The shard selection leaks `log2(shardCount)` bits. The
  `/api/users/search` fallback is not used by the PIR client, but the OPRF route
  remains rate-limited by account/IP. Local benchmark p95 on 2026-12-20 was
  11.252 ms (research target ≤10 ms not met on the shared host; regression gate
  p95 <50 ms passed).
- **OHTTP is not a latency-free or metadata-free channel.** Local 2026-12-20
  measurements show +153 ms mean added latency across two targets (+202.2 ms for
  GET prekey-bundle, +103.7 ms for POST groups/sync). Relay/gateway separation
  and production key config are documented in `docs/10`; production round-trip
  evidence is an operator gate.
- **KT v2 has no VRF.** The index is `SHA-256("nyx-kt-v2-index" || search_key)`;
  a party holding `search_key` can compute indexes. The fail-open policy for
  `unavailable`/`unverifiable`/`unknown-subject` and the two-auditor design are
  documented in `docs/34` §34.8. The Java auditor is a forked upstream
  implementation and is not shipped by `deploy.yml`; install is manual.
- **X-Wing is hybrid, not pure ML-KEM.** It includes X25519 as a hedge.
- **Tier B is not quantum-safe.** Platform dependencies (TLS/QUIC, WebRTC
  DTLS-SRTP, WebAuthn, VAPID, WebTransport certificates) remain classical/hybrid.
  No classical privacy/anti-abuse credential is approved; the allowlist is empty
  as of 2026-12-21.
- **Backup is manual.** `.nyxbak` export/restore is tested, including sealed
  attachments, but there is no scheduled automatic backup.
- **Custom document parsers are not Signal-grade.** PDF metadata scrubbing uses
  regular expressions and OOXML/ODF sanitization rewrites the ZIP container in
  hand-written TypeScript; they are covered by fuzz targets and hostile-input
  tests, but no external security review has examined them.
- **Real device/battery benchmarks do not exist.** Only desktop and CPU-throttled
  proxy measurements exist.
- **Fuzzing scope.** Nightly fuzz covers parser/framing paths; it is not a proof
  of memory safety for every Rust dependency. The vendored `vendor/signal/spqr`
  Cargo.lock is the unmodified upstream lock (not used by the shipped WASM build)
  and keeps documented upstream advisory IDs in the weekly audit until a re-pin.
- **Review status.** This document is a request, not a result. `docs/audit/`
  tracks engagement status and findings; the table is empty until a reviewer
  returns findings.

## 36.6 Questions for reviewers

1. Does X3DH v2 without standalone classical DH provide forward secrecy and
   authentication equivalent to the claimed construction, given X25519 is inside
   X-Wing?
2. Are the ML-DSA context strings sufficient to prevent cross-protocol signature
   reuse across bundle, handshake, group, recovery, KT, and burner?
3. Does X3DH v2 derivation bind every bundle field (including classic/PQ OTPK) so
   substitution always changes the derived key?
4. Do sealed box v2 and group v4 bind nonce/AAD/header/ciphertext so no value can
   be reused across recipients, conversations, or eras?
5. Is the conversation-token + Privacy Pass send proof binding (conversation,
   epoch, commitment, single-use tag) sufficient to prevent replay,
   cross-conversation reuse, and double-spend under retries?
6. Can a malicious gateway turn an allowlisted OHTTP request into a confused
   deputy, especially on routes that return user data or mutate state?
7. Does the KT v2 verifier reject all downgrade paths, and do monitor/gossip fail
   closed when verification is unavailable?
8. Does the PIR two-server client fail closed on tamper, desync, rollback, and one
   server down without leaking which slot is real? Are the three-candidate cuckoo
   queries and `ix` checks sound?
9. Does the SPQR state sealing and v2-only wire path preserve forward secrecy and
   post-compromise security claims, including across reload/restore?
10. Does storing FTS5 shadow tables inside the encrypted SQLite database preserve
    the local-search privacy claim, including during rekey and backup/restore?
11. Are at-rest keys and `.nyxbak` attachment/media-key frames domain-separated
    enough to prevent cross-context key reuse?
12. Is 8 KB padding and 1:1 cover traffic sufficient for the claims in `docs/26`,
    or must those claims be weakened?
13. Is the media sanitizer allowlist/parser boundary safe for untrusted MP4/WebP
    and legacy document rejection? Are filenames sufficiently neutralized?
14. Are there cryptographic issues with deriving multiple seeds from `masterSeed`
    (encryption, PQ, signing, prekey, signing-v2) and with the current production
    profile assertions?

## 36.7 Requested finding format

For each finding:

```
Severity: Critical | High | Medium | Low
Location: path/file.ts:line (and related spec/vector)
Claim: what should happen
Scenario: attacker steps + assumptions (network, server, DB dump, device)
Impact: confidentiality/integrity/authentication/metadata
Suggested fix: minimal change, not a redesign
```

Findings that require a saved-format change (`docs/04`) must say so explicitly:
the change touches security properties and needs a phase plan (`docs/45`) and
review, not just a patch. Track findings and closure evidence in
`docs/audit/README.md`.

## 36.8 What this document does not claim

- There is no bug-free guarantee.
- No “quantum resistant” claim for Tier B, KT v1, or removed legacy paths.
- No claim that metadata (graph/timing/volume) is hidden.
- No claim that production-scale capacity or production round trips are measured;
  local numbers are labeled as local.
- No claim that an external audit has occurred — it has not been sent or
  completed.
