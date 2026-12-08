# Pass 8 — Scope, method, constraints

Date: 2026-11-02. Base: `dd1426be` **plus pending working tree changes
committed** (fix for N7-01…N7-04 from pass 7). Pass reports 1–7 read more
first (`AUDIT_REPORT.md`, `pass-2/`…`pass-7/`).

Pass 8 prioritizes:

1. **verify fix pass 7 in working tree** — not just reading the diff, though
   execute third party API calls used by the fix;
2. **check that seven passes have never been executed**: `cargo test` sidecar and
   `pnpm audit --prod` (F-13);
3. **special focus: client state** — what is actually stored, what is
   is actually called, and does fix pass 7 work at runtime.

## Method

- `git diff` is read first; each fix is ​​mapped to its path
  (`defaultFetchProof` → route → gateway → limiter; `saveKtState` →
  `ktSearchKeyRowId` → libsodium; logout → `clearKtStates`/`clearKtConfigPin`).
- For library calls, **not type read**: `crypto_kdf_derive_from_key`
  executed with the same package and version (`libsodium-wrappers@^0.8.4`,
  `web/package.json:52`) — that's where N8-01 appears.
- The "already tested" claim is challenged by reading the test mock
  (`ktMonitoring.test.ts:55` mocks `deriveKtSearchIndexKey`), not only
  see the green result.

## Which is executed on this pass

| Check | Results |
|---|---|
| `npx tsc --noEmit` (server) | **exit 0** |
| `npx tsc --noEmit` (web) | **exit 0** |
| `npx oxlint server/src web/src` | **0 error**, 230 warning |
| `pnpm --filter @nyx/shared run build` | **exit 0** |
| `pnpm --filter nyx-server run test` | **786 tests, 784 passes, 0 fails, 2 skips** |
| `npx tsx --test tests/ohttp.test.ts` | **18/18 lulus** |
| `vitest run` 6 KT files | **61/61 pass** |
| `vitest run` ktMonitoring + ktBundleProofV2 + dexieMigration | **35/35 lulus** |
| `cargo test` sidecar | **6/6 lulus** |
| `pnpm audit --prod` | **No known vulnerabilities found** (F-13 covered) |
| Probe libsodium `crypto_kdf_derive_from_key` | **THREW** `TypeError: subkey_len must be an unsigned integer` |

## What is NOT executed (limitations)

- E2E Playwright/WebTransport, fuzz, 58 Go KT tests, drill DR/restore, DR oracle,
  `cargo test` to `packages/spqr-wasm` (sidecar only).
- The entire vitest web suite is not running; only 9 files touch KT
  and Dexie migration.
- The impact of N8-02 is measured from the code (loopback dispatcher + `clientIpTag`), no
  from a real load test with OHTTP active.
- End-to-end OHTTP behavior is not executed in the browser; what was tested was
  unit/integration test server and client path reading.
