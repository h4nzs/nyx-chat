# Pass 14 — improvements

| ID | Issue (file:line) | Failure scenarios | Repair | Evidence |
|---|---|---|---|---|
| P14-01 | `web/src/lib/linkHistoryExport.ts` (previously `presign`), `web/src/lib/historyArchiveSignature.ts` (new) | `ready` only carries `size`/`digest`/`sealedKey`; there is no evidence of who created the archive. The server/storage can point the new device to another blob whose size+digest matches the forged pointer. | Older devices sign manifest `domain‖versi‖deviceId penerima‖size‖records‖digest` with ML-DSA-65 (`PQ_V2_DOMAINS.HISTORY`). Without the V2 identity key, the archive is not sent (fail-closed). | `historyArchiveSignature.test.ts` (6 tests: canonical manifest, valid signature, tamper digest/size/records/deviceId, other key, other domain, corrupted form). |
| P14-02 | `web/src/lib/linkHistoryImport.ts` | Import unlocks and writes lines without checking the archiver. | Signature verified BEFORE `openArchiveKey`; The number of imported records must be equal to the signed `records`. | `linkHistory.test.ts` (13 tests passed, including "send signature ML-DSA manifest with ready"). |
| P14-03 | `server/src/routes/linkHistory.ts`, `server/src/utils/linkHistory.ts` | `ready` accepts pointers without proof; any session can claim to use another device's key. | `ready` must be `records` + `signature` (4412 char) + `signingKeyV2` (2603 char), and `signingKeyV2` must be byte-identical to the uploading device's `Device.signingKeyV2`. The sealed state keeps it all; `download` returns `deviceId`, `records`, `signature`, `signerSigningKeyV2`. Old states without signatures are considered non-existent. | `server/tests/linkHistory.test.ts` (length validation, new state field). |
| P14-04 | `docs/40` §40.6/§40.10.1, `docs/12` | The document states the maker's signature is "unworked." | Rewritten: manifest + domain `NYX-PQ-HISTORY-V1`, verification sequence, and honest residual (server can still serve its own generated keys). | Document review. |

## Still open

- **Closed at pass 15**: the signing key is tied to a QR fragment (`#k=`), so the server cannot serve its own generated key. See `docs/audit/pass-15/40-fixes.md`. Older records below are preserved as history.
- **Anker KT for signing key** (not used; see pass 15): verification key still comes from
  servers share archives, so a malicious server can serve up its crafted keys
  own + matching signature. Option: after `complete`, new device
  compares `signerSigningKeyV2` with the account KT entry. Need a decision
  sequence (login rotates identity key and writes new KT) and handling
  when KT `unavailable`. Recommendation: make comparison "mandatory when KT
  available, mark unverified if not", do not block import.
- **E2E**: `deviceLinking.spec.ts` has not been executed (requires stack + R2).
