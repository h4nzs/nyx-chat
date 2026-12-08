# Pass 15 — Scope, method, constraints

Date: 2026-12-03. Base: `f0818e71` (pass 14, archive ML-DSA signature).
This pass closes residual pass 14: the signer verification key is sent
archive shared server.

## Sudut pandang

Attacker **malicious server**: serves an archive with a crafted public key
own + matching signature. Question: how does the new device know
which key belongs to the old device without trusting the server?

## Design decisions (and why not KT)

Had considered comparing it with the Key Transparency entry. No
used because **sequence**: `approve`/login rotates identity to device key
new, so when importing the account KT entry already contains the new key, not the key
old device. The KT API only serves the most recent values (no historical lookup
that the client uses), so the comparison cannot prove the key
long.

Used: pin on **QR fragment** (`#k=`), off-line channel that has been
carries secret `s` on pass 13. The fragment is never sent to the server.
`k = BLAKE2b-256(signingKeyV2)` (43 char) is small enough for a QR code and cannot
be reversed.

## Area and files read

- `web/src/lib/historyArchiveSignature.ts`, `web/src/lib/deviceLinking.ts`,
  `web/src/components/LinkDeviceModal.tsx`, `web/src/pages/LinkDevicePage.tsx`,
  `web/src/lib/linkHistoryImport.ts`, `web/src/lib/linkHistoryRetry.ts`,
  `web/src/lib/storage/appKv.ts` (pola penyimpanan penanda retry).
- `web/src/lib/ktBundleProof.ts` (KT search based on `usernameHash`),
  `web/src/store/auth.ts` (urutan login/rotasi), `server/src/routes/auth.ts`
(approve writing KT + new device).
- docs/40 §40.10.1.

## Executed

| Check | Results |
|---|---|
| `npx tsc --noEmit` web | exit 0 |
| `vitest` deviceLinking + historyArchiveSignature + linkHistory + linkHistoryRetry | **37/37 lulus** |
| `oxlint` file changed | see final report |

## Not executed

- E2E `deviceLinking.spec.ts` (requires Postgres/Redis/server/Vite/R2): QR flow
  now brings `#s=…&k=…` and import requires pin; not yet proven in
  browser nyata.
