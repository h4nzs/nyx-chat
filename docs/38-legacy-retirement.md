# 38 — Single-Version Policy

Status: **active** (2026-11-16). Replaces the old conservation policy (“what
may be deleted") with the opposite policy: **one version, none
compatibility without any verifiable reason today**.

Background: the service is temporarily disabled and there is no user data. The complete plan is at
[`45-open-gap-closure-plan.md`](./45-open-gap-closure-plan.md).

## 38.1 Rules

1. Every old format reader path is **removed**, unless there is a written reason
   can be proven now — not "maybe there will be an old device later."
2. Any duplicate author paths **removed**; only one format is written.
3. Any labels `format beku` (frozen format), `jangan diubah` (do not change), or `pertahankan mutlak` (keep absolutely)
   revoked. What is preserved is the **property** (no plaintext in
   server, no identity on transport, uniform padding, fail-closed),
   not bytes.
4. Old local data may be lost: IndexedDB vault, mailbox token, SPQR state, pin
   KT, unsent outbox.
5. Tests that lock the old behavior are **rewritten** to the new invariant. No
   there were deleted tests without replacement, and there were no attenuated tests.
6. Completed plan documents are **deleted**, not kept as tombstones. Old
   references resolve through `docs/45` §45.7.

## 38.2 Deleted inventory (per phase)

The detailed removed-code inventory lived in the retired `docs/43`; git history
keeps it. In summary:

| Phase | Coverage | Point example |
|---|---|---|
| B — local data (✅ completed 2026-11-22, `db.ts` removed) | Dexie chain v1–v15, migration `nyx_bio_vault`, prefix `verified_conversation_`, fallback keychain/keyStorage/contact/message | was `web/src/lib/db.ts`; now all via SQLite (`storage/`), `biometricUnlock.ts:154,198,250` |
| C — protocol | ABI-1 pin, `ktValue-1`, v2/v3 group envelope, non-PQ write path when `signingKeyV2` is absent, SPQR v1 header + kill switch, `KT_SERVER_URL` | `ktConfigPin.ts`, `ktValue.ts`, `groupEnvelope.ts`, `crypto.ts:1304` |
| D — at-rest | ✅ done 2026-11-18 — bare base64url format (id keys `0`), `sealedLookupCandidates()`, `server/scripts/reseal-at-rest.ts` removed; only `ENC2:<keyId>:<payload>` + AAD | `server/src/utils/atRestSecrets.ts` |
| E — crypto | Blind RSA on `web/src/lib/privacyPass.ts` (**completed 2026-11-27**); OHTTP hybrid X-Wing (**completed 2026-11-27**, `docs/45` §45.2.4) | `privacyPass.ts`, `packages/shared/src/ohttp.ts` |

## 38.3 That is maintained as property

- Sealing at-rest: the key is never stored in a clear form on the disk.
- 8 KB traffic padding.
- `.nyxbak` backup is encrypted (format may change, properties may not).
- `SERVER_CAPABILITIES` as one negotiation source for two relays.
- KT monitor fail-closed, verdict per peer saved.
- LevelDB single-writer for KT logs.
- Metrics exporter loopback-only and event-only.

## 38.4 References

- Plan and reference map: [`45-open-gap-closure-plan.md`](./45-open-gap-closure-plan.md).
- Deleted plans: `docs/27`, `docs/29`, `docs/30`, `docs/35`, `docs/43` (§45.7 maps them).
