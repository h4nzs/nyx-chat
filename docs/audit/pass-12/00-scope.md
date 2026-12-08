# Pass 12 — Scope, method, constraints

Date: 2026-11-03. Base: `666f37c5` ("fix(audit): close finding pass 11 —
secure-default braid archive, IPv6 CIDR, message relay") **plus two working files
uncommitted tree** (`web/src/lib/api.ts`,
`web/src/lib/__tests__/clientVersion.test.ts` — fixes line 426 on
`GET /api/csrf-token`). Pass reports 1–11 are read first.

Pass 12 prioritizes:

1. **verify six fix passes 11** — N11-01/02 (default `advanced`), N11-03
(docs/33), N11-04 (message relay), N11-05 (CIDR IPv6 + validator), N11-06
   (timeout oracle);
2. **looking for new bugs that the fix introduces**, especially in validators
   New `OHTTP_TRUSTED_PROXIES` — unexecuted path pass 11
   (the probe uses the old function, not the new one);
3. **areas that pass 1–11 stated had not been executed**, this time really
   run: entire web suite (not just `src/lib`), `cargo test` sidecar,
   the Go KT suite (58 tests), DR oracle `-check`, and deterministic fuzz parser;
4. re-challenge the five highest risk "Verified-OK" claims (CSRF without
   cookie, urutan monitor KT, allowlist OHTTP, guard capability admin,
single source session cookie).

## Method

- `git show 666f37c5` read per file, then final code; every claim is fixed
  matched against **production callers**, not just added tests
  (e.g. `saveSpqrState` → `rotateSpqrStateForNewSession` → archive;
  `OHTTP_TRUSTED_PROXIES` → `relay.ts` → `relayApp` → `ohttpClientAddress`).
- New validator tested with **original function** (`tsx` import
  `server/src/ohttp/clientTag.ts`), including forms that the new test does not
  includes: CIDR without prefix (`10.0.0.0/`, `fd00::/`), double prefix, and CIDR
  IPv4-mapped.
- Fixed `clientVersion` tested with the full suite (not a single file), because
  The CSRF token cache lives in the module scope and the test sequence determines whether that path
  is skipped.
- "Verified-OK" claims are checked in the final code, not in commit comments.

## Which is executed on this pass

| Check | Results |
|---|---|
| `npx tsc --noEmit` (server) | **exit 0** |
| `npx tsc --noEmit` (web) | **exit 0** |
| `npx oxlint` on 4 changed files | **0 errors**, 0 warnings |
| `npx tsx --test tests/ohttp.test.ts` | **24/24 lulus** |
| `vitest run` 4 files (spqrEraArchive, spqrState, clientVersion, ktMonitoring) | **49/49 pass** |
| `vitest run` **entire web suite** (137 files) | **1136/1136 pass**, exit 0 |
| `cargo test` (`server/transport-sidecar`) | **pass**, 0 fails |
| `server/kt-query/build.sh test` (`go vet` + `go test ./...`) | **exit 0**, 4 packages `ok`, 0 `FAIL` |
| `go run . -check` (`tools/dr-oracle`) | **synonymous with regeneration**, exit 0 |
| `fuzz:parsers` (50 000 iterations) | **0 findings**, deterministic |
| Probes `invalidTrustedProxyReason` / `ohttpClientAddress` | `10.0.0.0/` and `fd00::/` **received as /0** → N12-01 |

## What is NOT executed (limitations)

- E2E Playwright/WebTransport (`web/e2e`) — needs Postgres, Redis, the dev server,
  Vite dev, and the sidecars; not executed on this pass.
- Drill DR Client (`scripts/client-restore-drill.sh`), drill KT v2
  (`scripts/kt-v2-restore-drill.sh`), drill alert (`scripts/drill-alerts.sh`),
and relay load test — not performed.
- `pnpm audit --prod` (requires network), `cargo clippy`/`cargo audit`.
- Nginx and `deploy/selfhost` changes read; not `nginx -t` and no
  tested through real traffic.
- `pnpm --filter nyx-web run build` (production bundle) does not run; which
  checked are `tsc --noEmit` and vitest.
- The number of Go tests is calculated from the packages that pass (`go test` without `-v` is not
  scoring per-test); `AGENTS.md`'s "58 tests" claim is not verified
  repeat the numbers, only pass/fail status.
