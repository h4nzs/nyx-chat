# Pass 9 — Scope, method, constraints

Date: 2026-11-02. Base: `09bc7d04` **plus** one working tree change
not yet committed (`web/src/lib/__tests__/ktMonitoring.test.ts`: test timeout
up to 20 sec, with no change in assertion). Pass reports 1–8 are read first.

Pass 9 prioritizes:

1. **verify two commit fixes born from pass 8** —
   `0a8a2e2b` (N8-01…N8-04) and `09bc7d04` (N5-01, N7-01);
2. **look for new bugs that the fix introduces**, especially on paths
   never run: anonymous KT route + tokenless OHTTP, and era archive
   braid v2;
3. **special focus: crypto workers & handshake** — SPQR and KDF era archives
   KT state is used.

## Method

- Fix reads as **diff**, then as final code; each claim is mapped to
the caller (`fetchKtProofAnonymously` → route → limiter → tag; rotate →
archive → `decryptSpqrMessage`; pins → `resolveConfig` →
`commitKtConfigPin`).
- For crypto claims, **executed**, not concluded:
  - `crypto_kdf_derive_from_key` is called by the package the app uses
    (`libsodium-wrappers@^0.8.4`) for correct form and for seed
    wrong size;
  - v2 era archive tested with **real WASM module** from `/tmp/era-probe`
    (untouched repo): 2/3/5/10/20/40 messages, plus reverse order.
- My one hypothesis (archive state must be advanced for the second message to open)
  **refuted by probe** and recorded as Verified-OK, so it passes
  the next one doesn't repeat it.

## Which is executed on this pass

| Check | Results |
|---|---|
| `npx tsc --noEmit` (server) | **exit 0** |
| `npx tsc --noEmit` (web) | **exit 0** |
| `npx oxlint server/src web/src` | **0 error**, 229 warning |
| `tsx --test` ktQuery + ohttp + rateLimitIdentity | **36/36 lulus** |
| `vitest run` 5 files (ktSearchIndexKey, ktConfigPinScope, spqrEraArchive, spqrState, ktMonitoring) | **39/39 pass** |
| `vitest run` 10 KT file + Dexie + spqrMessagePath | **100/100 pass** |
| KDF probe (correct shape) | 32 bytes, deterministic, different per seed |
| Probe KDF (seed 64/16/31 byte) | **THREW** `invalid key length` |
| Era archive probe: 40 messages + reverse order | **all keys match** |

## What is NOT executed (limitations)

- E2E Playwright/WebTransport, fuzz, 58 tests Go KT, drill DR/restore KT, DR
  oracle, `cargo test` (both sidecar and `packages/spqr-wasm`), entire suite
  vitest web.
- The impact of N9-01 is calculated from the code (bucket 240/min vs relay 120/min), not
  from a load test with OHTTP on.
- N9-02 depends on the hydration sequence `useAuthStore`; that sequence is read from
  code, is not triggered in the browser.
- N9-03 (archive churn) depends on how often new X3DH sessions are born in
  field — not measured.
