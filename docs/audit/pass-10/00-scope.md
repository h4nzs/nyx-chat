# Pass 10 — Scope, method, constraints

Date: 2026-11-02. Base: `bfca57c7` ("fix(audit): close finding pass 9 — tag
OHTTP relay client, KT pin fail-closed, archive braid") + working tree that is not
related (`docs/10-deployment-ops.md`, `ops/grafana/.../nyx-overview.json`).
Pass reports 1–9 are read first.

Pass 10 prioritizes:

1. **verify three fix passes 9** — N9-01 (relay client tag), N9-02 (KT pin
   fail-closed), N9-03 (churn arsip braid);
2. **look for regressions that the fix introduces**, especially in paths that don't
   executed when fix is created;
3. **areas that passes 1–9 state have never been executed**: Rust sidecar
   (`cargo test` never runs in this entire audit series) and
   **OHTTP edge topology** (nginx → relay → gateway → API) which is precisely
   determine whether the tag limiter works in production;
4. specific focus of this pass: **transport & edge** — WSS gateway (`realtime/gateway`)
   read full, and two 120/min buckets on the OHTTP line were measured with
   `express-rate-limit` sungguhan.

## Method

- `git show bfca57c7` read per file; each repair is matched with
  **the caller** and with **deploy configuration** (`ops/nginx`, `relay.ts`,
  `scripts/sync-selfhost.sh`), not just with the added tests.
- Claim limiter tested with **probe running real router**:
  `createOhttpRouter` and `createOhttpRelayApp` with `express-rate-limit`
  real, 140 requests, two different trusted tags / 140 `cf-connecting-ip`
  different. Results are printed, not inferred from comments.
- Braid archive claims tested with **`spqr.wasm` build** and module results
  Original `spqrState` (mock only IndexedDB/encryption at-rest), for two eras without
  message with `authKey` is different.
- `cargo test --offline` run for sidecar (25 tests: 19 protocols + 6
  certificate) — the first Rust execution in this audit.

## Which is executed on this pass

| Check | Results |
|---|---|
| `npx tsc --noEmit` (server) | **exit 0** |
| `npx tsc --noEmit` (web) | **exit 0** |
| `pnpm --filter nyx-server run test` | **1 failure**: `ipKey.test.ts` "wiring limiter" |
| `vitest run` 5 KT/SPQR files | **45/46 pass**; `ktMonitoring.test.ts` failed (`unknown-account`) |
| `cargo test --offline` sidecar | **25/25 lulus** (19 `protocol.rs` + 6 `main.rs`) |
| Gateway limiter probe (2 valid tags, 140 req) | **1st 429 at #121** |
| Probe limiter relay (140 different IP) | **1st 429 at #121**; gateway sees 120 tags |
| Braid era probe (2 era without message) | initial state **different** (118 B); archive filled **2 slots** |

## What is NOT executed (limitations)

- E2E Playwright/WebTransport, fuzz framing, 58 Go KT tests, drill DR/restore KT,
  DR oracle, entire vitest web suite, `pnpm audit --prod`.
- `cargo test` to `packages/spqr-wasm` completed with **0 tests** (target
  empty); there are no Rust unit tests for the WASM wrapper in the crate.
- Probe limiter using Express directly in loopback; he proves **behavior
  keyGenerator**, not a real production load going through nginx/Cloudflare.
- Forged `cf-connecting-ip` tested as header to relay; what is origin?
  can be reached directly (bypass Cloudflare) depending on the VPS firewall
  it's not in the repo.
