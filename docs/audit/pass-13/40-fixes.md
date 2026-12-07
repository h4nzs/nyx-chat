# Pass 13 — improvements

| ID | Issue (file:line) | Failure scenarios | Repair | Evidence |
|---|---|---|---|---|
| P13-01 | `web/src/lib/deviceLinkSas.ts` (deleted) | The malicious server generates random X-Wing pairs until the SAS 6 digits match (±10^6, offline), sending that key at `auth:linking_request`; old device seals `K` to server key, archive read, both screens show same code. | `s` 256-bit per QR secret is placed in **fragment** URL (`#s=`), new device sends `tag = BLAKE2b-keyed(s, transkrip kunci publik)` in `claim`; legacy devices verify tags BEFORE approve and `sendHistoryArchive` repeats verification before `presign`/`ready`. New file: `web/src/lib/deviceLinkTag.ts`. Approve without tag = locked. | `web/src/lib/__tests__/deviceLinkTag.test.ts` (7 tests: canonical transcript, tag changes when key/token/secret changes, foreign/empty/defective tags rejected); `linkHistory.test.ts` (key swapped → `LinkTagError`, no presign); `deviceLinking.test.ts` (URL + fragment parsing). |
| P13-02 | `server/src/routes/auth.ts` (`/link/claim`), `server/src/utils/deviceLinking.ts` | Previously the claim did not bring any evidence; the server can pass any key to the old device. | Mandatory `linkTag` (regex 43 base64url), stored in sealed pending, is passed along with `linkToken` to the old device. Pending without `linkTag` is considered non-existent (fail-closed). | `server/tests/deviceLinking.test.ts`: "pending without linkTag rejected"; 28/28 pass. |
| P13-03 | `web/src/components/LinkDeviceModal.tsx`, `web/src/pages/LinkDevicePage.tsx`, i18n 4 languages ​​| The old UI required humans to compare 6 digits; ticking without comparing turns off protection. | UI displays automatic verification status (green/red), approve button is locked if tag fails; new device rejects link without fragment `s` ("incomplete link"). Removed i18n SAS key, replaced `link_tag_verified`/`link_tag_failed` + `error_incomplete_link`. | i18n 4 language key parity; `npx tsc --noEmit` web exit 0. |
| P13-04 | `docs/40-link-history-archive.md` §40.10.1, §40.10.2, `docs/12` | The document still claims 6-digit SAS as a defense and says QR cannot carry a commitment. | Rewritten: fragment secret model + tags, honest residuals (fragments in browser history, fixed password to server, no creator signature), updated relay tables (`linkToken`/`linkTag`). | Document review; `git diff`. |

## Still open

- **Evidence E2E**: `deviceLinking.spec.ts` updated but not executed
  (need Postgres/Redis/server/Vite stack). Run before release.
- **Archive creator's signature** (ML-DSA on `digest`, verified against
  `Device.signingKeyV2` old device) remains missing. Not a gap
  claimed closed; requires the owner's decision whether records should be proven to be created
  old devices, not just aimed at new devices.
- **Sweep repo-wide**: this pass is device-linking area (P-SAS) only. Areas that
  not audited since pass 12 (brand/UI, marketing excluded, Go KT, sidecar
  Rust) should be the next round.
