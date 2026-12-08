# Pass 14 — Scope, method, constraints

Date: 2026-12-03. Base: `b8c3c541` (pass 13, QR secret tag). This pass
closing open items pass 13: **history archiver cryptographic proof**
(ML-DSA on archive manifest), which was previously noted as "unworked".

## Sudut pandang

**malicious server + storage attacker (R2/Redis)**: what could be
substituted in the archive pointer after `ready`. Pass 13 proved key
NEW device to old device; this pass proves the opposite direction — bytes
the archive is actually created by the old device.

## Area and files read

- `web/src/lib/linkHistoryExport.ts` (export flow → presign → ready),
  `web/src/lib/linkHistoryClient.ts` (kontrak transport),
`web/src/lib/linkHistoryImport.ts` (verification sequence → unlock → import),
  `web/src/store/auth.ts` (`getSigningV2KeyPair`), `web/src/lib/mlDsa`-related
  test (`web/src/lib/__tests__/mlDsa.test.ts`).
- `server/src/routes/linkHistory.ts` (presign/ready/download/consume),
  `server/src/utils/linkHistory.ts` (state + validation), `server/tests/linkHistory.test.ts`.
- `packages/shared/src/cryptoSuite.ts` (domain ML-DSA).
- `docs/40-link-history-archive.md` §40.6–§40.10, `docs/12-api-reference.md`.

## Method

Small manifest (`domain‖versi‖deviceId penerima‖size‖records‖digest`)
signed legacy device's ML-DSA-65 identity key and shipped with it
`ready`. The new device verifies the signature **before** unlocking
`sealedKey` and before writing the line. The server does not verify the signature
(don't have ML-DSA on Node) but binds `signingKeyV2` to
`Device.signingKeyV2` belongs to the uploader session, so attribution is on the server
consistent.

## Executed

| Check | Results |
|---|---|
| `pnpm --filter @nyx/shared run build` | exit 0 |
| `npx tsc --noEmit` web | exit 0 |
| `npx tsc --noEmit` server | exit 0 |
| `vitest run historyArchiveSignature.test.ts linkHistory.test.ts` | **19/19 lulus** |
| `tsx --test tests/linkHistory.test.ts tests/deviceLinking.test.ts` | **28/28 lulus** |
| `oxlint` changed files | see final report |

## What is NOT executed (limitations)

- E2E `deviceLinking.spec.ts` (including signed history import) yet
  run: need Postgres, Redis, server dev, Vite dev, R2. Noted as
  "not yet proven".
- Cross-verify with KT (binding signing key to log) yet
  done; need login/KT sequence decision — noted open in `40-fixes.md`.
