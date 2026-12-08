# Pass 2 — Scope, method, constraints

Date: 2026-10-31. Base: `73a5d656` ("fix(audit): close realtime authorization findings,
fail-closed device, and input limit") above `main`.

Pass report 1 (`docs/audit/AUDIT_REPORT.md`) is read first; pass 2 **no**
repeat existing findings unless they are still open, and prioritize:

1. verify each repair claim by reading the changed code;
2. look for new bugs **introduced** by that fix;
3. the area in pass 1 is not read (full `routes/users.ts`, `routes/stories.ts`,
   `routes/sessions.ts`, `routes/backup.ts`, `routes/previews.ts`, `routes/callTokens.ts`);
4. specific focus of this pass: **authorization at each endpoint** (chosen because of slot
   focus at the re-run prompt is empty).

## Method

- Diff commit fixes are read per file, then **each gate** is matched against
  **payload that the client actually sent** (not with comments/tests).
  This found two regressions: the gate server was correct, the client contract was not.
- Each finding is assigned a confidence and evidence level of `berkas:baris`.
- Pass 1 "Verified-OK" claims are rechecked at a minimum of the five most at risk:
  view-once authorization, realtime group gate, single-active-device, blind delete,
  and peer derivation.

## Which is executed on this pass

| Check | Results |
|---|---|
| `npx tsc --noEmit` (server) | exit 0 |
| `npx oxlint server/src web/src` | 0 error, 236 warning (`no-unused-vars`) |
| `pnpm --filter nyx-server run test` | **739 tests, 737 passes, 0 fails, 2 skips** (97 s) |

## What is NOT executed (same constraints as pass 1, added)

- Web vitest (no `web/src` files changed since pass 1 passed
  134/134 files), E2E Playwright, WebTransport E2E.
- `cargo test/clippy/audit`, 58 Go KT tests, drill backup/alert/load, fuzz parser,
  DR oracle — needs Postgres/Redis/sidecar/coturn/toolchain.
- `pnpm audit --prod`: need network. `pnpm-lock.yaml` changed in commit
  repair, so status 3 advisory pass 1 **not yet re-verified**.
- `routes/auth.ts` (1875 lines) fixed grep only for token patterns; flow
  register/login/recovery/PoW is not fully read.
- KT verifier WASM, SPQR crate, and Rust sidecars are not audited.
