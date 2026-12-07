# Pass 13 — cakupan, metode, batasan

Date: 2026-12-03. Base: `ed5bba8a` (brand wordmark) — last 12 pass
2026-11-03 (`docs/audit/pass-12`), so there is ~1 month of unaudited commits.

The priority of this round is determined by the audit prompt: **P-SAS first** — device
new on link-history unauthenticated. Initial verification finds design
SAS 6 digits (`web/src/lib/deviceLinkSas.ts`) is still vulnerable: the server can
generates random X-Wing key pairs until the 20-bit code happens to match
(±10^6 attempts, offline) then sends that key; no prior commitment
code is displayed. Therefore this round focuses on closing P-SAS, not sweeping
another directory.

## Area and files read

- End to end link flow: `web/src/pages/LinkDevicePage.tsx`,
  `web/src/components/LinkDeviceModal.tsx`, `web/src/lib/deviceLinking.ts`,
  `web/src/lib/deviceLinkSas.ts`, `web/src/lib/linkHistoryExport.ts`,
  `web/src/lib/__tests__/{deviceLinking,deviceLinkSas,linkHistory}.test.ts`,
  `web/e2e/deviceLinking.spec.ts`.
- Server: `server/src/routes/auth.ts` (blok `/link/*`),
  `server/src/utils/deviceLinking.ts`, `server/src/network/realtimeHandlers.ts`
  (`auth:request_linking_qr`), `server/tests/deviceLinking.test.ts`.
- Docs: `docs/40-link-history-archive.md` §40.4, §40.7, §40.10.1–§40.10.2,
`docs/12-api-reference.md`, `docs/14-auth-identity.md` (device linking section).
- i18n: `web/public/locales/{en,es,id,pt-BR}/{auth,settings}.json`.

## Metode / sudut pandang

**honest-but-curious server attacker / malicious server** angle: what could be
spoofed on the old client → relay → server → device path. Focus on
the authenticity of the archive recipient key (`pqPublicKey`), because it is the only path
which brings the archive key `K` out of the old device.

## Executed

| Check | Results |
|---|---|
| `npx tsc --noEmit` (web) | exit 0 |
| `npx tsc --noEmit` (server) | exit 0 |
| `npx oxlint` changed files | 0 errors (2 old warnings on the server, not from this change) |
| `vitest run` entire web (162 files) | **1205/1205 pass** |
| `tsx --test tests/deviceLinking.test.ts tests/linkHistory.test.ts` | **28/28 lulus** |
| `pnpm --filter nyx-server run test` | **866 passes, 0 fails, 4 skips** (2m12s) |
| i18n key parity 4 languages ​​| no lost/extra keys |

## What is NOT executed (limitations)

- `web/e2e/deviceLinking.spec.ts` **not run yet**: needs Postgres, Redis,
  dev server, Vite dev, and two browser contexts. Specs have been updated
  (waiting for badge `link-tag-status` + `#s=` in URL), but not yet proven in
  this machine — is recorded as “unproven”, not passed.
- Drill restore client, KT v2, alerts, and Go/Rust suite: untouched loop
  this.
