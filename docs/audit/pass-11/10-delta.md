# Pass 11 — Delta report

Basis: `0c337be9`. Pass 1: `AUDIT_REPORT.md`. Pass 2–10: `pass-2/`…`pass-10/`.
New find: `20-findings.md`. Verification fix: `30-verify-fixes.md`.

## One paragraph summary

Four of the five fix pass 10s actually closed the find, and for the first time
I can close with a strong proof of execution: the current gateway limiter
uses `clientRateLimitTag` whose tag is **only trusted if the API process
holding the same `OHTTP_INTERNAL_TOKEN`** (`app.ts:413` sets it — this
my main concern: the test could pass because it sets its own token, temporarily
forget production), the relay uses the client's HMAC address as the key, and tests it
running the original router (140 requests, two tags) so the 429 in #121 is no longer there
happened. `CF-Connecting-IP` is now only read from trusted hops, and nginx
override it in **six** blocks. What went wrong was on the client side: fix N10-04
makes `spqrEraArchive.test.ts` **red** (2 tests), and after tracing
throughout the caller `saveSpqrState` I found a deeper reason — in
production only has two state writers and both are `advanced: true`, so state
what N10-04 claims ("two eras without messages takes up two slots") **can't
achieved through real channels**. The guard is mechanically correct but inertia is in
production, and the default `advanced: false` points to the wrong side: the caller
new ones that forget to tag will **quietly** throw out the old era — bug class N5-01
returned without a sound. `docs/33` documentation on the same commit as well
claiming test results that are actually red. Current HEAD: green server, web
red 4 tests (2 of them from this commit, 2 environmental/pre-existing).

## A. Diperbaiki / diverifikasi

| ID | Bukti | Verdict |
|---|---|---|
| N10-01 (KT monitor sequence) | `planKtMonitor(states)` is called before `resolveConfig` (`ktBundleProof.ts:852-866`); test `ktMonitoring` passed; `refreshKtAnchor` which was also missed **didn't** remove the anchor because `checkBundleAgainstKeyTransparency` already refreshed it when the anchor was empty (`ktBundleProof.ts:733`) | **Closed** |
| N10-02 (two OHTTP limiters) | Gateway: `keyGenerator: clientRateLimitTag` (`routes/ohttp.ts:71-77`) + production set token (`app.ts:413`). Relay: key `relayClientTag(token, alamat)` (`relayApp.ts:113-130`). Test: 140 requests two tags → 0×429, one tag → 429 at #121; relay 140 address → 0×429 | **Closed** |
| N10-03 (trust header relay) | `ohttpClientAddress` uses socket address first, header only if hop ∈ `OHTTP_TRUSTED_PROXIES` (`clientTag.ts:127-152`); nginx overwrites `CF-Connecting-IP $remote_addr` in 6 blocks (`ops/nginx/nyx.conf:196,214,228,364,382,396`) and `set_real_ip_from 127.0.0.1/::1`; second `server` only `listen 127.0.0.1:3000` | **Closed** → N11-05 (CIDR IPv6) |
| N10-04 (braid archive) | `advanced` is stored in the sealed row (`spqrState.ts:104-150`), rotation only when `current.advanced` (`:331-360`), real authors mark `true` (`crypto.ts:470,574`) | **As per design, but inertia in production** → N11-01/02/03 |
| N10-05 (red server suite) | `ipKey.test.ts:77-79` asserts `clientRateLimitTag(req)`; `pnpm --filter nyx-server run test` **exit 0** | **Closed** |
| N9-01, N9-02, N9-03, N8-xx | Nothing changed since pass 10 other than the above; related tests passed | Remain closed |

## B. Still open

| ID | Status | Notes |
|---|---|---|
| N11-01 | **New (Low, high confidence)** | `spqrEraArchive.test.ts` 2 tests failed → red web suite, red CI unit |
| N11-02 | **New (Low)** | Inertial guard `advanced` in production; default `false` leads to loss of soundless era |
| N11-03 | **New (Info)** | `docs/33` claims "two eras without messages → archive remains one slot"; implementation produces **0** slots |
| N11-04 | **New (Info)** | Relay prints a suggestion to set `OHTTP_TRUSTED_PROXIES` every boot, even though selfhost is **required** to clear it |
| N11-05 | **New (Info)** | `OHTTP_TRUSTED_PROXIES` ignores IPv6 CIDR without warning (proven via probe) |
| N11-06 | **New (Info)** | `x3dhOracleInterop` passes 60 sec mark while Go cache is cold → red suite on clean machine |
| `clientVersion.test.ts` | **Pre-existing** | Also failed on `bfca57c7` (bisect); not this commit regression |
| F-13 | Not verified | `pnpm audit --prod` needs network |
| CSP `style-src 'unsafe-inline'` | Open, deliberate | Not a script execution vector |
| Coverage | Open | E2E, fuzz, Go KT, drill, DR oracle `-check`, web suite beyond `src/lib` |

## C. New regression

1. **Braid era archive (2 red tests).** `spqrEraArchive.test.ts:138,187` wrote
   state era with `saveSpqrState(...)` **without** `advanced`; because it is default
   now `false`, `rotateSpqrStateForNewSession` doesn't archive anything:
   `expected [] to have a length of 1` and `expected [] to have a length of 3`.
   The same commit updates `spqrState.test.ts` (adding
   `advanced: true` on the fixture) but **doesn't** update the era archive test
   who is precisely the keeper of that feature.
2. **Claims documentation that is no longer correct.** `docs/33-spqr-wasm.md:448-450`
   states "two eras with different initial states and no messages → permanent archive
   **one** slot"; with marker `advanced`, two eras without traffic
   generates **zero** slots. The number "one slot" written is the test result
   which is now red.

## D. New findings

| ID | Level | Concise |
|---|---|---|
| N11-01 | Low (High) | 2 era archive tests failed → red `pnpm --filter nyx-web test`, red unit CI |
| N11-02 | Low (Medium-High) | Condition N10-04 cannot be achieved via production `saveSpqrState`; default `advanced: false` endangers new callers |
| N11-03 | Info (High) | `docs/33` claims test results are actually red |
| N11-04 | Info (High) | Relay start warning conflicts with selfhost (clear) instructions |
| N11-05 | Info (High) | IPv6 CIDR on `OHTTP_TRUSTED_PROXIES` silently ignored (probe) |
| N11-06 | Info (Medium) | Oracle interop timeout 60 sec when Go cache is cold |

## E. Test & checks this pass

- `npx tsc --noEmit` server **0**, web **0**.
- `pnpm --filter nyx-server run test`: **exit 0**.
- `vitest run` 109 file `src/lib/__tests__`: **943/947**; failed: 2 era archives,
  1 `clientVersion` (pre-existing, terbisect), 1 interop oracle (timeout, lulus
when run alone 11 sec).
- Probe `ohttpClientAddress`: IPv4 CIDR matched, IPv6 CIDR not, peer not
  trusted to use a socket.
- Not executed: E2E, fuzz, Go KT, drill, DR oracle `-check`, `cargo test`,
  web suite beyond `src/lib`.

## F. Recommended follow-up sequence

1. **N11-01** — update two era archive tests: states representing elapsed eras
   cross must be `advanced: true`; add one case of "no traffic era"
   which expects archives to be **fixed** (not increased) for new behavior
   locked in the correct test.
2. **N11-02** — reverse default: `advanced` default `true`, and the caller
   Writes the initial state of the era (not yet available) using the explicit flag `fresh: true`.
   That way new summoners can't quietly erase the old era.
3. **N11-03** — correct sentence `docs/33` (0 slots instead of 1) and stop
   referring to the red test.
4. **N11-04** — reduces the relay start message to one informational line
   call both profiles (selfhost: empty; Docker: nginx CIDR), or print
   only if the target gateway is not a loopback.
5. **N11-05** — support IPv6 CIDR (or deny with start warning) so
   mis-set does not change to one shared bucket asymptotically.
6. **N11-06** — increase the timeout of interop tests or oracle pre-builds in CI.
