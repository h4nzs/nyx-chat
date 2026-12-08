# Pass 11 — Scope, method, constraints

Date: 2026-11-02. Base: `0c337be9` ("fix(audit): close finding pass 10 —
OHTTP limiter per client, trust header relay, braid era marker"). Working tree
clean (`git status --porcelain` is empty). Pass reports 1–10 are read first.

Pass 11 prioritizes:

1. **verify five fix passes 10** — N10-01 (KT monitor sequence), N10-02 (two
   limiter OHTTP), N10-03 (`CF-Connecting-IP` relay), N10-04 (penanda
`advanced` archive braid), N10-05 (wiring limiter test);
2. **regressions that the fix introduces**, especially on paths that don't
   run when fix is created — full web suite (always stated "no
   run" in passes 4–10) run this pass, and that's precisely where the regression occurs
   muncul;
3. **areas that passes 1–10 indicate have not been executed**: all
   `web/src/lib/__tests__` (109 files, 947 tests) and `deploy/selfhost`
   (README, `verify-boot.sh`, `install-user.sh`) which this commit also changed;
4. special focus: **crypto & client state** (`spqrState` / ratchet path v2) and
   **OHTTP edge topology** (nginx `real_ip` → relay → gateway → API).

## Method

- `git show 0c337be9` read per file; each claim is matched against
  **its production call**, not just with the added tests. For N10-04
  means: `grep -rn "saveSpqrState(" web/src` → only **two** caller
  (`utils/crypto.ts:470`, `:574`), both `advanced: true`.
- Regression N10-01 is searched by reading the body `monitorKeyTransparency` after
  early return (whether `refreshKtAnchor` is also missing) and look for the caller
  Another `refreshKtAnchor`.
- N10-03 tested with **native function** (`tsx` import
  `server/src/ohttp/clientTag.ts`), including forms not covered by the new test
  (CIDR IPv6).
- Failure of `clientVersion.test.ts` **bisected** with `git worktree` on
  `bfca57c7` (node_modules/dist symlinked; worktree removed afterwards) for
  distinguish this commit regression from an existing failure.

## Which is executed on this pass

| Check | Results |
|---|---|
| `npx tsc --noEmit` (server) | **exit 0** |
| `npx tsc --noEmit` (web) | **exit 0** |
| `pnpm --filter nyx-server run test` | **exit 0** (includes 20 tests `ohttp.test.ts` + 3 new limiter tests) |
| `vitest run` 5 KT/SPQR files (like pass 10) | **40/42**; `spqrEraArchive.test.ts` **2 fails** |
| `vitest run src/lib/__tests__` (109 files) | **943/947 pass, 4 fail** (2 era archives, 1 pre-existing `clientVersion`, 1 oracle interop timeout) |
| `vitest run src/lib/__tests__/clientVersion.test.ts` in `bfca57c7` | **failed too** → pre-existing |
| `vitest run src/lib/__tests__/x3dhOracleInterop.test.ts` (warm Go cache) | **pass**, 11 seconds |
| Probe `ohttpClientAddress` (original function) | IPv4 CIDR **match**; IPv6 CIDR `fe80::/10` **IGNORED**; `::1` exactly matches; untrusted peer → socket address |

## What is NOT executed (limitations)

- E2E Playwright/WebTransport, fuzz framing, 58 Go KT tests, drill DR/restore KT,
  DR oracle `-check`, `cargo test` (no Rust changes), `pnpm audit --prod`.
- Full `vitest run` outside `src/lib/__tests__` (component/store) no
  executed; the full web suite took longer than this budget pass
  (109 files `src/lib` only 530 seconds).
- Change `ops/nginx/nyx.conf` read, not `nginx -t` and not tested
  via real nginx; the "header overwritten" claim comes from the config directive,
  not from real traffic.
- Is `OHTTP_INTERNAL_TOKEN` really the same between the API process and the relay in
  VPS cannot be checked out from the repo (the secret is only there); which
  verified is the code path (`app.ts:413`, `relay.ts:76`).
