# 30 — Post-Parity Implementation Plan — **REDACTED 11-16-2026**

This plan is complete and its contents no longer apply as a plan, so
all contents are deleted. This file is maintained **only as an address** so that
references to `docs/30 §30.x` in the code, `CHANGELOG.md`, and other documents do not become
dead link.

- Kebijakan pengganti: [`43-single-version-plan.md`](./43-single-version-plan.md)
§43.1 (postulate) and §43.5 (single version).
- Completely still open items from this plan were adopted into
  [`43-single-version-plan.md`](./43-single-version-plan.md) §43.7 — MLS/WS-J,
native/WS-K client, WS-H residual, `cmd/kt-client` interop, KT snapshot.
- Source of topics: `docs/04` (crypto), `docs/10` §10.12
  (observability), `docs/32`/`docs/34` (KT), `docs/33` (SPQR), `docs/39` §39.5
  (drill KT), `docs/41` (gate CI), `docs/42` (PIR).
- Complete contents (for audit trail, not to be read as a plan):
  `git show a61a7f7e:docs/30-post-parity-implementation-plan.md`.

## Remaining reference matches in other documents

Many docs and code comments still write `docs/30 §30.x`. Fill in that section
has been deleted, so the equivalent:

| Old reference | Source of life |
|---|---|
| §30.2 (Signal pins) | `NOTICE` (single source of the commit pins) |
| §30.8 WS-D (SPQR) | `33-spqr-wasm.md` |
| §30.9 WS-E (calls/TURN) | `10-deployment-ops.md` §10.6, `12-api-reference.md` (`/api/keys/turn`) |
| §30.11 WS-G (engineering, fuzz ≥1 hour, oracle) | `11-testing.md`, `41-quality-ci-roadmap.md` §6.3/§9.4 |
| §30.12 WS-H (anti-abuse, `ABUSE_REGISTRATION_GUARD`) | `10-deployment-ops.md` env table, `docs/41` |
| §30.10 WS-F (local storage + search) | `05-message-pipeline.md`, `42-pir-two-server-sharded.md`, `41` §6.7 |
| §30.5 WS-A (KT) | `32-key-transparency-kt.md`, `34-key-transparency-verifier.md` |
| §30.7 WS-C (backup) | `31-backup-format.md`, `39-disaster-recovery-runbook.md` |
| §30.20 progress | `41-quality-ci-roadmap.md` (only state table: `STATUS.md` for capabilities) |
