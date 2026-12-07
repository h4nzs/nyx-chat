# Pass 10 — Delta report

Basis: `bfca57c7`. Pass 1: `AUDIT_REPORT.md`. Pass 2–9: `pass-2/`…`pass-9/`.
New find: `20-findings.md`. Verification fix: `30-verify-fixes.md`.

## One paragraph summary

All three fix pass 9s are correct in essence, but **two of them do not reach
goal written in the commit message**, and this pass proves it with
running code, not reading comments. N9-01 tags API per client —
probe shows gateway forwarding 120 different tags — but **two limiters
Another 120/min on the same line is still one global bucket**: `ohttpLimiter` in
gateway (`req.ip` = loopback) and limiter relay (`req.ip` = nginx). Probes: 140
requests with two valid tags still get 429ed at #121; 140 `cf-connecting-ip`
Differently, the relay also hit 429 on #121. So it is failure that creates verification
KT `unavailable` for everyone **still available**, even with a limit of 120/minute
which is tighter than the 240/min bucket it replaces. N9-03 only
cycles **byte-identical** state; A new X3DH session produces an initial state
different (118 B, proven), so two eras without messages still take up two slots
archive. N9-02 works (unknown-account/unreadable fail-closed) but the order
in `monitorKeyTransparency` makes the path "nothing monitored yet" throws
first — existing test `ktMonitoring` turns red. Plus one test
server that still asserts the old function name (`ipKey.test.ts`), the current HEAD
**not green**: 1 server test + 1 web test failed.

## A. Diperbaiki / diverifikasi

| ID | Bukti | Verdict |
|---|---|---|
| N9-01 (tag mechanism) | Relay computes `HMAC(secret, alamat)`, gateway removes claim header from envelope and sets relay value, API consumes `clientRateLimitTag`; probe shows 120 different tags all the way to gateway | **Partially closed** → N10-02/N10-03 |
| N9-02 (fail-closed pin) | `resolveKtConfigPin` differentiates `pin`/`empty`/`unknown-account`/`unreadable`; `resolveConfig` throws for the last two (`ktBundleProof.ts:539-544`); `ktConfigPinScope.test.ts` 5/5 | **Closed** → sequence regression N10-01 |
| N9-03 (archive churn) | `sameState()` + guard `unchanged` (`spqrState.ts:330-348`); new test passed | **Partial** → N10-04: identical states only |
| N8-01…N8-04, N7-01, N5-01 | Unchanged since pass 9; related tests remain passed on this pass | Remain closed |
| Sidecar Rust | `cargo test --offline`: 19 protocol tests + 6 pass certificate tests | **Verified execution** (first time) |

## B. Still open

| ID | Status | Notes |
|---|---|---|
| N10-01 | **New (Medium)** | `monitorKeyTransparency` calls `resolveConfig` before state check; account has not been hydrated → throw, red test |
| N10-02 | **New (Medium)** | Gateway + relay still one bucket 120/minute global → N9-01 not yet closed in production |
| N10-03 | **New (Low)** | The relay trusts `cf-connecting-ip` that nginx passes without normalization |
| N10-04 | **New (Low)** | N9-03 only cycles identical states; a new era without a fixed message shifting archives |
| N10-05 | **New (Low)** | `ipKey.test.ts` confirms `clientIpTag`, code uses `clientRateLimitTag` → red server suite |
| F-13 | Not verified | `pnpm audit --prod` needs network |
| CSP `style-src 'unsafe-inline'` | Open, deliberate | Not a script execution vector |
| Coverage | Open | E2E, fuzz, Go KT, drill, DR oracle, full web suite, `cargo test` spqr-wasm |

## C. New regression

1. **KT monitor**: N9-02 makes `resolveConfig` throw for
   `unknown-account`. Because `monitorKeyTransparency` resolves the config
   **before** `runKtMonitorOnce` check state list, path "no one
   monitored" no longer returns `{checked:0}` — it throws. Impact
   production: tick monitor 6 hours when the store has not been hydrated / after logging out
   always errors (caught the loop, but never reaches the fast path).
   Proof: `ktMonitoring.test.ts:408` failed.
2. **Red server suite**: `server/tests/ipKey.test.ts:77-79` still searching
   `secureKeyGenerator = (req) => clientIpTag(req)`; `rateLimiter.ts:24` kini
using `clientRateLimitTag(req)`. This test is a guard "no IP
   raw on the key limiter”, so the failure wasn't just cosmetic — it had to be
   updated, not deleted.

## D. New findings

| ID | Level | Concise |
|---|---|---|
| N10-01 | **Medium** (High) | `monitorKeyTransparency` resolves config before state check → `unknown-account` throws; red test |
| N10-02 | **Medium** (High) | `ohttpLimiter` gateway and limiter relay both global 120/minute (loopback); probe 429 in #121 |
| N10-03 | Low (Medium) | The relay reads `cf-connecting-ip` from the header passed by nginx; can be made if the origin is directly accessible |
| N10-04 | Low (High) | The N9-03 archive cycle is for byte-identical states only; the initial state of a new era is always different |
| N10-05 | Low (High) | Test `ipKey` confirms the old function name; server suite failed 1 test |

## E. Test & checks this pass

- `npx tsc --noEmit` server **0**, web **0**.
- `pnpm --filter nyx-server run test`: **1 fail** out of ±940 tests
(`wiring limiter: keyGenerator memakai clientIpTag, bukan IP mentah`).
- `vitest run` 5 files: **45/46**; one failed
(`monitorKeyTransparency > tanpa state siap`).
- `cargo test --offline` sidecar: **25/25**.
- Probe limiter: gateway 429 at #121 for two valid tags; relay 429 at #121 for
  140 different IPs.
- Archive probe: two eras without messages → **2 slots** used; different initial states.
- Does not run: E2E, fuzz, Go KT, drill, DR oracle, full web suite,
  `cargo test` spqr-wasm (still compiling).

## F. Recommended follow-up sequence

1. **N10-02** — equal identity across all three layers: gateway uses
   `clientRateLimitTag(req)` (tag is available before body is read), relay
   using `trust proxy` for nginx loopback + `proxy_set_header CF-Connecting-IP $remote_addr` in both nginx blocks. Without this improvement
   The N9-01 has no production feel and the bucket is tighter than before.
2. **N10-01** — move `resolveConfig` **after** check "none
   state" (or make `monitorKeyTransparency` return `{checked:0}` when
   `states` is empty), then keep fail-closed for real verification.
3. **N10-05** — update test assertion to `clientRateLimitTag`; don't loosen it.
4. **N10-04** — decide: save the marker "this era was once advanced" (generation)
   instead of comparing bytes, or rotation only when the active state is different
   from the last one written.
5. **N10-03** — relay takes address from `req.socket.remoteAddress` and only
   using XFF from a trusted proxy; nginx overrides the CF header explicitly.
