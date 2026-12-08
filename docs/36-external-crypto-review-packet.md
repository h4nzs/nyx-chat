# 36 — External Cryptography Review Packet (Tier A PQ + KT v2)

> **Status (2026-10-23): package ready to send; review has not yet been conducted.** Documents
> this is material for an independent reviewer — not a claim that the system has
> audited. Until the review is complete and the findings are closed, NYX remains **not permitted
> claimed** "post-quantum" for production and there has never been a production build
> with the PQ gate on.

## 36.1 Review goals

Request an independent assessment of NYX's new cryptographic implementation and
untested of time**, with a focus on changing pathways in migration
post-quantum (Tier A) and log Key Transparency v2. Reviewers are not solicited
auditing all applications; the limit is in §36.2.

Expected output: severity findings (Critical/High/Medium/Low) with
`file:line`, attack scenarios, and impacts; plus an explicit statement if something
the claims in §36.3 cannot be verified from this material.

## 36.2 Ruang lingkup

**Included (in scope, Tier A):**

| Areas | Construction | Main file |
|---|---|---|
| Identity signature v2 | ML-DSA-65 (FIPS 204), context domain per usage | `packages/shared/src/mlDsa.ts`, `cryptoSuite.ts`, `web/src/workers/crypto.worker.ts` |
| Pre-key v2 bundle | ML-KEM (X-Wing) + ML-DSA-65 identity, signature on all materials | `packages/shared/src/pqBundle.ts`, `server/src/routes/keys.ts`, `utils/mlDsa.ts` |
| X3DH v2 | **No classic DH**; X-Wing as the only KEM, ML-DSA for authentication | `packages/shared/src/pqHandshake.ts`, worker op `x3dh_*` |
| Sealed box v2 | X-Wing + AEAD, one receiver | `packages/shared/src/pqSeal.ts` |
| Group messaging v4 | Sender key + ML-DSA-65 above header+ciphertext | `packages/shared/src/groupEnvelope.ts`, `web/src/utils/crypto.ts` |
| Ratchet v2 | braid SPQR (ML-KEM), state ter-seal, negosiasi `ackV:2` | `web/src/lib/spqr*.ts`, `packages/spqr-wasm`, `vendor/signal/spqr` |
| KT v2 | Log ML-DSA-65 + indeks SHA-256, verifier WASM, monitor/gossip | `packages/keytrans-v2`, `server/kt-query`, `web/src/lib/ktMonitoring.ts`, `ktGossip.ts` |
| Metadata | OHTTP (RFC 9458, P-256 HPKE), cover traffic 1:1 | `packages/shared/src/ohttp.ts`, `server/src/ohttp/*`, `web/src/lib/coverTraffic.ts` |
| PIR directory | XOR-PIR two servers + sharding (`xor-pir-v1`), records are `ix`+checksum, manifest is marked ML-DSA-65; client queries two shares via two OHTTP relays | `packages/shared/src/pir.ts`, `server/pir-sidecar/*`, `server/src/pir/*`, `server/src/routes/pir.ts`, `web/src/lib/pirManifest.ts`, `web/src/lib/pirClient.ts` |
| At-rest | XChaCha20-Poly1305 + `ENC1:`, Argon2id, domain-separated seed | `web/src/lib/keychainDb.ts`, worker `storePrivateKeys` |

**Not included (out of scope, intentionally):**

- **Tier B** which is still classical/hybrid: TLS/QUIC, WebRTC DTLS-SRTP,
  WebAuthn, Web Push VAPID, WebTransport certificate. This is the exception
  documented, not a bug that needs to be "post-quantumed" in this review.
- **External PIR audit (4d)** — the `chalametpir-v1` path was replaced by `xor-pir-v1`
two servers (`docs/42`); service, proxy, and client already exist but are default
  dead;
  host production and audit figures yet.
- **Anonymous group credentials** — blind RSA and anonymous issuance removed
  2026-10-23; no endpoint or client code remains. PQ credentials
  not yet available; BRaccoon/blind UOV remains research.
- **BRaccoon / blind UOV** — research, no production code yet.
- Current format (`docs/04`) — v1 format is retired
  (`docs/38`); reviewer checks whether the properties (sealing, padding, hybrid/PQ)
  is truly enforced by the formats that clients use today.

## 36.3 Requested claims are verified

1. **There is no classical-only in the Tier A application path.** X25519 only appears in
   in X-Wing (hedge), not as a standalone DH; nothing
   `crypto_box_seal`/`crypto_sign_ed25519_*` for new data.
2. **X3DH v2 binds the entire transcript.** Identity, signed pre-key, OTPK
   (classic & PQ), and the ML-DSA signature goes into key derivation with
   domain separation; no unknown-key-share or key substitution.
3. **Domain separation ML-DSA is adequate** for bundle, handshake, group, recovery,
   KT, and burner — one signature cannot be reused in another context.
4. **Sealed box v2 secure for single recipient**: unique nonce, AAD binding
   context, there is no reuse of ephemeral keys.
5. **Group v4**: signature includes header + ciphertext + `senderKeyId`;
   sender key distribution does not reveal identity; member rotation/removal
   completely cut off access.
6. **KT v2**: tree head signed with ML-DSA, verifier fail-closed, monitor
does not write state before verification, gossip detects split-view; no
   there was a silent downgrade to v1.
7. **SPQR**: session root is from X3DH v2; v2 is only sent after peer
   prove able to read (`ackV:2`); kill switch stops sending,
   not reading.
8. **Fallback v1 does not open downgrade**: network/server attackers do not
   can force v1 without being detected, and accepting v1 does not weaken the v2 session
   which already exists.
9. **OHTTP**: relay does not see content, gateway does not see IP; token scoped
   cannot be used for mutations; key pin fail-closed in abnormal rotation.
10. **At-rest**: `ENC1:` uses the master seed derived key with splitting
    domains; password/recovery phrase cannot be recovered from DB.

> Blind credential and anonymous issuance removed 2026-10-23; neither of them
> including claims requested to be verified.

## 36.4 Existing proof (re-executable)

| Bukti | Perintah | Cakupan |
|---|---|---|
| Official KAT | `cd server && npx tsx --test tests/cryptoKnownAnswer.test.ts tests/mlDsa.test.ts` | X25519/Ed25519/BLAKE2b/ChaCha20 KAT RFC; XChaCha cross-implementation; Argon2id RFC 9106; **ML-DSA-65 ACVP**; **X-Wing draft-06 App. C** |
| Cross-language Oracle | `cd tools/dr-oracle && go run . -check` | X3DH v2, KEM, kdfChain, AEAD — Go implementation without libsodium |
| Oracle vector in client | `cd web && npx vitest run src/lib/__tests__/x3dhOracleVectors.test.ts src/lib/__tests__/x3dhOracleInterop.test.ts` | The client uses the same vector |
| Group v4 | `cd web && npx vitest run src/lib/__tests__/groupV4Signature.test.ts` | ML-DSA signature on group envelope |
| KT (v2 log — the only log since `docs/38`) | `cd server/kt-query && bash build.sh test` + `web/src/lib/__tests__/keyTransparencyV2.test.ts`, `ktBundleProofV2.test.ts`, `ktMonitoring.test.ts`, `ktGossip.test.ts` | Proof/read, auditor, snapshot, fail-closed monitor, split-view |
| E2E browsers | `cd web && pnpm exec playwright test --project=chromium` | X3DH v2, `sigV:2` group, PQ-only burner, ML-DSA recovery, device linking, group credentials, OHTTP |
| Benchmarks | `pnpm --filter nyx-web run bench:pq` and `bench:pq:throttle` | Desktop + 6x CPU throttling proxy |
| PIR service | `cd server/pir-sidecar && cargo test && cargo clippy --all-targets -- -D warnings`; `cd server && npx tsx --test tests/pir.test.ts tests/pirShards.test.ts tests/pirSnapshotJob.test.ts` | Snapshot/epoch, sharding + `dbRoot`, query opaque, proxy auth/rate-limit |
| PIR client | `cd web && pnpm exec vitest run src/lib/__tests__/pirClient.test.ts src/lib/__tests__/pirContract.test.ts src/lib/__tests__/userSearch.test.ts` | XOR two servers, slot candidate, manifest signature, `PIR_DESYNC`/`PIR_TAMPERED`/`PIR_ROLLBACK`, fail-closed OHTTP |
| Classic guard | `node scripts/check-pq-only.mjs` | 0 new Tier A symbols; 13 legacy exceptions listed with `removalGate` |

Numbers when this package was written: server suite 561+ tests (0 failed), KAT 11 tests,
KT Go 31 tests, KT web 12+9+17 tests, E2E PQ v2 + 4 residual flows pass. Reviewers
it's best to run it yourself, not accept this number.

## 36.5 Residuals that reviewers must read

These are not "footnotes" — they all limit security claims:

- **Metadata is not lost with PQ.** Social graph, timing, volume, and patterns
  online is here to stay; OHTTP/cover traffic only reduces it partially.
- **PIR 4b + 4c service/proxy + client, 4d harness.** WASM/worker, OHTTP
  POST/binary, hint cache, and epoch retry are in place; benchmark harness too
  there are, but the production and audit host figures are not yet; hint ~9.39 MB for
  N=1000/record 2 KB, startup ~20.6 s, and superlinear setup (~18.2 min in
  N=10,000); default is off. Staleness epoch limited job refresh snapshot
  daily (~24 hours); manual rebuild remains. Don't claim production.
- **KT v1 has been deprecated** (`docs/38`, 2026-10-28): the only log is
  KT v2 (ML-DSA-65) and read already cutover to v2; `KT_SERVER_URL` remaining only
  triggers one boot warning. No login backfill: pre-launch had none
  pre-v2 account (path `backfillKtV2IdentityOnLogin` removed in pass-19).
- **Tier B** remains hybrid/classical (see §36.2).
- **Blind RSA and anonymous issuance have been removed 2026-10-23**; group auth
  now token-first. PQ (BRaccoon/blind UOV) credentials don't exist yet and have
  not been audited.
- **X-Wing is not pure ML-KEM**; he hedges with X25519.
- **PIR two servers are in the code but default is off.** `/api/pir/*`
  only proxy to sidecar shard loopback (one process per role/per shard);
  The client sends two shares via two OHTTP relays and fail-closes if one
  server down. Production figures and audits not yet available. The line `/search` is authenticated still
  returns profile + public key (limited by rate limit per account/IP), so
  authenticated enumeration has not been covered by PIR.
- **Legacy v1 still read** (old messages/sessions/credentials). New denylist is possible
  0 after clean v1 audit; see `pnpm --filter nyx-server run audit:v1`.
- **Real device/battery benchmarks** do not exist yet; only desktop + proxy
  throttling.
- **This review has not yet been conducted** — this document is a request, not a result.

## 36.6 Specific questions for reviewers

1. Does X3DH v2 without classic DH still provide forward secrecy and
   equivalent authentication, considering the X-Wing already contains the X25519?
2. Is `PQ_V2_DOMAINS` (FIPS 204 context string) sufficient deterrence
   cross-protocol signature reuse, including for data of the same length?
3. Does X3DH v2 key derivation bind all bundle fields (including OTPK
   classic/PQ) so that substitution of one of the components always produces a key
   different?
4. Do the sealed box v2 and envelope group v4 have the correct nonce/AAD?
   can't be reused across recipients/conversations?
5. Does the `serial = SHA-384(preparedMsg)` commit scheme add linkability
   invisible? Do serials need to be HMACized before saving?
6. Is anonymous issuance (bank token → redeem → commit ticket) really
   breaking the purchase link ↔ presentation, or there is a time correlation that must be
   documented as residual?
7. Does the KT v2 verifier reject all downgrade paths to v1, and does
   monitor/gossip fail-closed in unverified state?
8. Can SPQR negotiation (`ackV:2`) be forced down by MITM, and whether
   kill switch leaving unreadable v2 messages?
9. Does fallback v1 (prekey, recovery, migration, credential) open
undetected downgrade? `nyx_legacy_v1_usage_total` metrics and auditing
   DB is provided to measure usage, not to prevent it.
10. Is OHTTP allowlist + token scoped enough to restrict the gateway as
    confused deputy, especially for endpoints that return user data?
11. Is 8 KB padding and 1:1 traffic cover sufficient for the claims written in
    `docs/26`, or does that claim need to be weakened?
12. Are there any cryptographic issues with reusing `masterSeed` for
    several derived seeds (encryption, PQ, signing, prekey, signing-v2)?

## 36.7 Format of requested findings

For each finding:

```
Severity: Critical | High | Medium | Low
Location: path/file.ts:line (and related spec/vector)
Construction: what should happen
Scenario: attacker steps + assumptions (network, server, DB dump, device)
Impact: confidentiality/integrity/authentication/metadata
Suggested fix: minimal change, not a redesign
```

Findings that require a saved format change (`docs/04`) should be flagged
explicit: the change touches security properties, so it needs a phase plan
(`docs/43`) and reviews, not just patches.

## 36.8 What this document does not claim

- There is no bug-free guarantee.
- No "quantum resistant" claims for Tier B, KT v1 read path, or credential
  v1.
- There is no claim that metadata (graph/timing/volume) is hidden.
- There is no claim that the code has been audited — quite the opposite.
