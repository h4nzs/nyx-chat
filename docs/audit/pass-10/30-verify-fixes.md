# Pass 10 — Verify fix pass 9 (commit `bfca57c7`)

## N9-01 — relay client tag for accountless OHTTP traffic: **PARTIALLY CLOSED**

The mechanism is true and tested:

- The relay calculates `HMAC(secret, alamat)` and sends it along with the internal token
  (`server/src/ohttp/relayApp.ts:112-126`, `server/src/ohttp/clientTag.ts:79-83`);
raw addresses do not exit the process.
- Gateway dumps claim `x-nyx-ohttp-internal` / `x-nyx-ohttp-client-tag` from
  **in an envelope**, then install the relay value
  (`server/src/ohttp/gateway.ts:118-146`); test `ohttp.test.ts` locks this.
- The API uses that tag first: `clientRateLimitTag` =
  `ohttpRelayClientTag ?? ohttpTokenSubjectTag ?? clientIpTag`
  (`server/src/utils/clientIp.ts:96-98`).
- Tags without a valid internal token are not trusted
  (`clientTag.ts:93-105`) — probes with false tags do not return buckets.

**Not covered:** two other 120/min limiters on the same line still
using `req.ip` loopback — `ohttpLimiter` gateway (`routes/ohttp.ts:62-66`) and
limiter relay (`relayApp.ts:105-108`). Probe: 140 requests with two valid tags →
429 at #121; 140 `cf-connecting-ip` different in relay → 429 in #121. So
the availability failures that were at the heart of N9-01 are still present, and the limits of their effectiveness
(120/min) is tighter than the 240/min bucket it replaces. Noted
as **N10-02**; spoofing CF header as **N10-03**.

## N9-02 — fail-closed configuration pin: **CLOSED, with sequence regression**

`resolveKtConfigPin` (`web/src/lib/ktConfigPin.ts:147-171`) distinguishes four
circumstances; `resolveConfig` throws for `unknown-account` and `unreadable`
(`ktBundleProof.ts:539-544`), and only accepts config without comparison on `empty`.
Fixed per-account isolation: PK `kt-config:<userId>`, logout does not delete,
`clearKtConfigPin` is for rotation/wipe only; `ktConfigPinScope.test.ts` passed
(including case `unknown-account` and broken lines).

Regression: `monitorKeyTransparency` calls `resolveConfig` **before**
check the state list (`ktBundleProof.ts:855`), so the path "does not exist yet
monitored” throws when the account is not yet hydrated — test `ktMonitoring` which is
there is a failure (`N10-01`). Fail-closed on the verification path itself remains true;
what's wrong is the order.

## N9-03 — rotation without traffic v2 does not shift archives: **PARTIAL**

`sameState` + the `unchanged` guard (`web/src/lib/spqrState.ts:322-348`) prevent a
rewrite when the active state is **byte-identical** to slot 0. Two new tests
pass for that case.

However the initial state of a new X3DH session depends on `authKey`, so it is always different.
Probe with original `spqr.wasm`: two messageless epochs generate initial state
118 bytes are **not the same**, and the archive contains **2 slots** — churn ones
explained N9-03 still occurs. The new test uses `stateBytes(1)` twice,
so it tests for states that no real flow produces. Noted as
**N10-04**.

## Five re-challenged "Verified-OK" claims

1. **Allowlist OHTTP only narrow targets** — persist. All 20 tests
   `ohttp.test.ts` passed on this pass server suite (the only failure there
   in `ipKey.test.ts`), including the method+path pair `POST /api/keys/kt/search`
   and his `GET` rejection.
2. **State KT not written before verification** — persist in
   `runKtMonitorOnce` (state saved after `verifyMonitor`); what is broken is
   it's the wrapper that throws before it gets there (N10-01), not the sequence
   penulisan state.
3. **Pins don't leak between accounts** — persist. `ktConfigPinScope.test.ts` passed
   5/5 on this pass (A's pin cannot be read, B's account, no account ID to
   read/write).
4. **Read-only era archives are sufficient for many messages** — survive. Test
   `spqrState` pass; probe pass 9 (40 messages + reverse order) is not repeated
   because there is no change in the read path, and this pass adds to the evidence
   that the problem is just churn (N10-04).
5. **CSRF exception only without session cookies** — persisted.
   `hasSessionCookie` covers `at`/`rt`/`embed_at` (`server/src/app.ts:430-434`)
and the only exception is `/api/pir/query` + `/api/keys/kt/search`
   (`app.ts:445-452`); the cookied path still goes through `doubleCsrfProtection`.

## Rust execution log (first time in audit series)

`cargo test --offline` in `server/transport-sidecar`:

```
19 passed (protocol.rs: framing/CHAFF/HELLO/limit)
 6 passed (main.rs: rotasi & validitas sertifikat lokal)
```

This partially closes the 4–9 pass coverage gap that always said “Rust doesn't
executed." `cargo test --offline` to `packages/spqr-wasm` also completed:
**0 tests** (one target, `test result: ok. 0 passed`). This means wrapper behavior
WASM is still only tested via the TypeScript harness against build artifacts — no
by Rust tests in the crate itself.
