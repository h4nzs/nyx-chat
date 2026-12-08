# Pass 7 — Scope, method, constraints

Date: 2026-11-01. Base: `dd1426be` ("fix(audit): disconnected socket on logout
device and expand guest id Burner") in `main`, working tree clean.

The previous report is read first (`AUDIT_REPORT.md`, `pass-2`…`pass-6`).
Pass 7 prioritizes:

1. verify fix pass 6 (`dd1426be`) and fix pass 5 (`b774116c`) by reading
   changed code;
2. areas that the previous six passes declared **unread**: Key verification
   Transparency **on client** (`ktMonitoring`, `ktGossip`, `ktConfigPin`,
   `ktSubject`, `ktBundleProof`, `keyTransparencyV2`) — modules that determine
   whether KT logs are truly verified or simply trusted;
3. special focus of this pass: **state KT & query anonymity** (what is stored
   clients, what is sent to the KT service, and whether verification failure is possible
   write state).

## Method

- KT files are read from outside to inside: storage (`db.ts` → `ktMonitoring`,
`ktGossip`, `ktConfigPin`) → verification path (`checkBundleAgainstKeyTransparency`)
→ scheduler (`startKtMonitorLoop` in `App.tsx`) → message path
  (`extractTreeHeadField`/`recordPeerTreeHead`).
- Every "sealed" claim is matched against **what's actually in it
  IndexedDB**: value vs index key. This is who discovered N7-01.
- Every "fail-closed" claim is tested (`ktMonitoring.test.ts` ensures
  line does not change when verification is rejected) and is confirmed to be the caller
  (`App.tsx` actually runs the loop — N7-02).

## Which is executed on this pass

| Check | Results |
|---|---|
| `npx tsc --noEmit` (server) | **exit 0** |
| `npx tsc --noEmit` (web) | **exit 0** |
| `npx oxlint server/src web/src` | **0 error**, 230 warning |
| `pnpm --filter nyx-server run test` | **785 tests, 783 passes, 0 fails, 2 skips** |
| `vitest run` 6 KT files | **60 tests, 60 passes** (6/6 files) |

## What is NOT executed (limitations)

- E2E Playwright/WebTransport, `cargo test` (spqr-wasm & sidecar), `pnpm audit --prod` (F-13), Go KT test (58), drill, fuzz, DR oracle.
- `packages/keytrans-wasm-v2` (verifier implementation in Rust) not read;
  this report checks **usage** of TypeScript's verifier, not correctness
  internal WASM.
- The anonymity of KT queries is only assessed from the client code (whether via OHTTP/PIR);
  Real network behavior was not tested.
