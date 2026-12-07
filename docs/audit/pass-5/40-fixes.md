# Pass 5 — Perbaikan

Date: 2026-11-01. Finding base: `10-delta.md`, `20-findings.md`, `30-spqr.md`.
There are no changes to wire formats, primitives, padding, or version gates.

| ID | Repair | File | Proof/test |
|---|---|---|---|
| **N5-02** | `spqrRatchet.ts` doc corrected: this module **used** production message path (worker op `spqr_ratchet_*`), with three gateways (`spqr-ratchet` capability in both relays, `ackV: 2` in sealed payload, kill switch that only stops send/ad). The old paragraph (\"not yet used production message path\") is a malicious drift in the crypto file. | `web/src/lib/spqrRatchet.ts` | `tsc` web; SPQR suite 6 files |
| **N5-03** | The silent skip on the v2 crypto suite was removed as a \"green\" path: if `packages/spqr-wasm/dist/spqr.wasm` is not present, there is now a test that **FAILED** (\"spqr.wasm artifact ... is required\") in addition to the rest of the suite remaining skipped so that machines without the artifact can still run non-WASM tests. | `web/src/lib/__tests__/spqrSession.test.ts` (+ two other SPQR files) | run `vitest run spqr` with artifacts soft removed → suite fails, not passes |
| **N5-04** | Correction comment N4-03 corrected to reflect actual behavior: parser only reads **first frame**; bytes after the declared payload are ignored (not rejected). Not a security issue — uni paths are indeed one frame per stream — but comments should not promise non-existent objections. | `server/transport-sidecar/src/main.rs` | just comment; `cargo test` sidecar is run to ensure it still compiles |

## N5-01 — decision: (b) documented, not (a) per-era archive

Pass 5 finds asymmetry: path **v1** saves cross-era messages in pass three slot
`previous_session_states` (`FALLBACK ERA ARSIP`), while lane **v2** only stores
one braid state per conversation which is **deleted** on new session
(`deleteSpqrState`). Pending v2 messages bypass session rotation therefore failing
opened (`error`), not saved.

Selected: **(b) the current behavior is made an explicit decision and
documented**, not (a) per-`sessionId` archives. The reason:

1. (a) change the state model (key per era + era selection on read) and
   touching on braid storage format — that's a protocol decision, not a patch, and
   must be double-sided + E2E tested before release.
2. Braid SPQR is designed for lost/out-of-order messages **in one
   session**; what is not promised is cross session rotation. Session rotation occurs
   when the X3DH is new (new session key), and at that point the message has not yet been sent
   from the old era do not have the same roots.
3. Saving a braid archive adds confidential data in Dexie (and in backup) without
   proven need — no reports of cross-era v2 message loss yet.

Consequences that operators/users should be aware of (noted in `docs/33` §33.8
and CHANGELOG): **session rotation disconnects unsent v2 messages from the era
previous**; v1 messages at the same position remain archive saved. Later
decided otherwise, the way is to save the braid state per `sessionId` and
letting readers try out the available eras (archive pattern v1) — that change
must be accompanied by two-era test and E2E `spqr.spec.ts`.

## Which is still open (honest)

| Item | Status |
|---|---|
| **F-13** `pnpm audit --prod` | Not yet running (needs network); 0/5 passes run it. |
| **`style-src 'unsafe-inline'`** | Disengaja (blok `<style>` loader). |
| **Race single-active-device sidecar** | Not explored/changed — needs a design decision. |
| **`30-spqr.md` §7 (UNVERIFIED)** | \"Send failed after braid forward\" has not been tested both sides. It is not yet a finding because it has not been proven; the test requires a double-sided harness + WASM artifact. |
| **Coverage** | Full `routes/auth.ts`, WASM KT, detailed `metrics.rs`, Rust execution/fuzz transport. |
