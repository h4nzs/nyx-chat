# 38 — Single-Version Policy

Status: **active** (2026-11-16). Replaces the old conservation policy (“what
may be deleted") with the opposite policy: **one version, none
compatibility without any verifiable reason today**.

Background: the service is temporarily disabled and there is no user data. The complete plan is at
[`43-single-version-plan.md`](./43-single-version-plan.md).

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
6. Completed plan documents have their contents **deleted**, not saved as
   "reference" (see `docs/27`, `docs/30`, `docs/35`).

## 38.2 Deleted inventory (per phase)

File and line details are in `docs/43` §43.3. In summary:

| Phase | Coverage | Point example |
|---|---|---|
| B — local data (✅ completed 2026-11-22, `db.ts` removed) | Dexie chain v1–v15, migration `nyx_bio_vault`, prefix `verified_conversation_`, fallback keychain/keyStorage/contact/message | was `web/src/lib/db.ts`; now all via SQLite (`storage/`), `biometricUnlock.ts:154,198,250` |
| C — protocol | ABI-1 pin, `ktValue-1`, v2/v3 group envelope, non-PQ write path when `signingKeyV2` is absent, SPQR v1 header + kill switch, `KT_SERVER_URL` | `ktConfigPin.ts`, `ktValue.ts`, `groupEnvelope.ts`, `crypto.ts:1304` |
| D — at-rest | ✅ done 2026-11-18 — bare base64url format (id keys `0`), `sealedLookupCandidates()`, `server/scripts/reseal-at-rest.ts` removed; only `ENC2:<keyId>:<payload>` + AAD | `server/src/utils/atRestSecrets.ts` |
| E — crypto | Blind RSA on `web/src/lib/privacyPass.ts` (**completed 2026-11-27**), KEM X25519 on OHTTP (**open**) | `privacyPass.ts` |

## 38.3 That is maintained as property

- Sealing at-rest: the key is never stored in a clear form on the disk.
- 8 KB traffic padding.
- `.nyxbak` backup is encrypted (format may change, properties may not).
- `SERVER_CAPABILITIES` as one negotiation source for two relays.
- KT monitor fail-closed, verdict per peer saved.
- LevelDB single-writer for KT logs.
- Metrics exporter loopback-only and event-only.

## 38.4 Rujukan

- Rencana induk: [`43-single-version-plan.md`](./43-single-version-plan.md).
- Plans that have been deleted contain: `docs/27`, `docs/30`, `docs/35`.
