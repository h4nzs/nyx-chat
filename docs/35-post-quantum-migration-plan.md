#35 — Post-Quantum Migration Plan — **REDACTED 11-16-2026**

All phases of this plan have the status *implemented*, so their contents are deleted. this file
retained **only as an address** so that no reference to `docs/35 §35.x` is made
becomes a dead link. There are no migrations left to plan: no
there is no user data and no old version of the client.

- Kebijakan pengganti: [`43-single-version-plan.md`](./43-single-version-plan.md)
§43.1 (postulate) and §43.5 (single version).
- The PQ format that was previously planned here is the source of its life: `docs/04`
  (bundle v2, KEM-X3DH, sealed box, group v4), `docs/32`/`docs/34`
(KT value v2, ABI verifier 2), `docs/37` (group privacy).
- Privacy Pass no longer uses Blind RSA (random tokens, §43.4.1). OHTTP now
  dual-suite: new clients use the X-Wing, while the P-256 remains the fallback
  for legacy clients (§43.12.4) — not PQ-only. The latest status is at
  [`43-single-version-plan.md`](./43-single-version-plan.md) §43.4.
- OPRF/PIR flag in §35.7 is obsolete: PIR is now two XOR-PIR servers with
  sharding (`docs/42`, `docs/41` §6.7).
- Full content (audit trail): `git show a61a7f7e:docs/35-post-quantum-migration-plan.md`.
