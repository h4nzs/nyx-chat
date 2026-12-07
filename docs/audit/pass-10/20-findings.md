# Pass 10 — New finds

Pass 1–9 findings were not repeated; see `10-delta.md`. All the evidence below is from
of the code that is read **and** executed on this pass.

---

## N10-01 (Medium, high confidence) — KT monitor throws before knowing there is a state that needs to be monitored

**Quick.** Fix N9-02 makes `resolveConfig` fail-closed for pins that are not
can be read:

```ts
// web/src/lib/ktBundleProof.ts:539-544
const pinState = await resolveKtConfigPin();
if (pinState.status !== 'pin' && pinState.status !== 'empty') {
  throw new Error(`kt: pin konfigurasi tidak bisa dibaca (${pinState.status}) — verifikasi ditunda`);
}
```

But `monitorKeyTransparency` resolves the config **first**, before
`runKtMonitorOnce` checked to see if there was any state that needed to be monitored:

```ts
// web/src/lib/ktBundleProof.ts:855
const resolved = await resolveConfig(deps.fetchConfig ?? defaultFetchConfig);
const verifier = deps.verifier ?? (await loadKtVerifier());
const outcome = await runKtMonitorOnce({ ... states: deps.states ... });
```

`resolveKtConfigPin` returns `unknown-account` if
`useAuthStore.getState().user?.id` is empty (`ktConfigPin.ts:151-153`) — ie
right at boot before hydration, after logging out, or when verification is running
in the logout window. In that condition the monitor now **throws**, even though
there is no single line `ktMonitoring` to check.

**Proof of execution.** Existing tests fail in HEAD:

```
FAIL src/lib/__tests__/ktMonitoring.test.ts > monitorKeyTransparency
     > tanpa state siap → tidak memanggil jaringan
Error: kt: pin konfigurasi tidak bisa dibaca (unknown-account) — verifikasi ditunda
 ❯ resolveConfig src/lib/ktBundleProof.ts:542:11
 ❯ monitorKeyTransparency src/lib/ktBundleProof.ts:854:20
 ❯ src/lib/__tests__/ktMonitoring.test.ts:408:21
```

**Impact.** `startKtMonitorLoop` catches errors per step and does not stop,
so it's not a crash. What's missing is the fast path `{checked:0, changed:[]}`:
every 6 hour tick when the account is not yet hydrated does config + throw work,
and the behavior guard test was red. This also indicates a fragile sequence:
fail-closed should apply when **verifying**, not when deciding
is there any work.

**Fix.** Move `resolveConfig` after empty state check, or
return `{checked:0, changed:[]}` early if `loadKtStates()` is empty.
Don't weaken fail-closed on the path that actually verifies.

**Test that caught it.** Existing test `ktMonitoring` (failing now);
add one empty case `states: []` + `user` expecting
`{checked:0}` without calling `fetchConfig`.

---

## N10-02 (Medium, high confidence) — the other two OHTTP limiters are still one global 120/min bucket

**Compact.** N9-01 fixes `ktProofLimiter` (240/min, per tag relay). But the
same OHTTP line has **two** limiters that don't use tags:

```ts
// server/src/routes/ohttp.ts:62-66
const ohttpLimiter = rateLimit({
  windowMs: 60_000,
  limit: 120,
  standardHeaders: true,
  legacyHeaders: false,
});
```

There is no `keyGenerator`, so `express-rate-limit` uses `req.ip`. Gateways
called relay via loopback (`createLoopbackDispatcher('http://127.0.0.1:PORT')`),
so `req.ip` = `127.0.0.1` for all users. The same applies to
separate process relay:

```ts
// server/src/ohttp/relayApp.ts:105-108
const limiter = rateLimit({ windowMs: 60_000, limit: options.rateLimitPerMinute ?? 120, ... });
```

`relayApp` doesn't set `app.set('trust proxy', ...)`, and nginx **doesn't**
send `X-Forwarded-For`/`X-Real-IP` to relay (`ops/nginx/nyx.conf:179-186`,
`:335-342`) — just `Host`. As a result `req.ip` relays also the nginx address
(`127.0.0.1`), one bucket for all clients.

**Proof of execution (probe with original router).**

```
GATEWAY two distinct trusted tags -> first 429 at request #121 (140 sent)
RELAY 140 distinct cf-connecting-ip -> first 429 at request #121
RELAY gateway saw 120 distinct client tags
```

If buckets follow tags, 140 requests with two tags (or 140 IPs) do not
maybe hit 429. The number 121 proves a common counter.

**Impact.** Closed scenario N9-01 — two reasonable clients exhaust the allotment,
then all KT verifications become `unavailable` + backoff — **still happening**, and
now the effective limit is 120/minute, stricter than the 240/minute bucket
used to be at `ktProofLimiter`. Attackers without accounts can still trigger it; routes
anonymous KT proof. `docs/34` §34.7 states this issue is "closed", so
the documentation is now more optimistic than reality.

**Fix.** (a) `ohttpLimiter` uses `keyGenerator: (req) => clientRateLimitTag(req)` — the tag is available in the header before the body is read;
(b) the relay is given `trust proxy` which is exact for nginx loopback **and** nginx
send `CF-Connecting-IP $remote_addr` (instead of forwarding client headers) in
both relay blocks; or (c) relay limits are raised/removed and enforced
submitted to the API already per-tag, with metrics/alerts 429.

**Test that caught it.** Integration test: 140 requests from loopback with two
Valid relay tags must **not** return a 429 before the per-tag bucket is exhausted.
Tests like this can use a real router without an OHTTP envelope (limiter running
before body).

---

## N10-03 (Low, medium-high confidence) — the relay trusts the `cf-connecting-ip` passed by nginx

**Concise.** `ohttpClientAddress` selects the header first:

```ts
// server/src/ohttp/clientTag.ts:71-75
const cfIp = req.headers['cf-connecting-ip'];
if (typeof cfIp === 'string' && cfIp.trim() !== '') return cfIp.trim();
if (typeof req.ip === 'string' && req.ip !== '') return req.ip;
```

The comment is correct for traffic **through Cloudflare**: edge overrides that header.
But the nginx block for relay only sets `Host`
(`ops/nginx/nyx.conf:179-186`); other client headers are passed as is. When
origin can be reached directly (VPS firewall is the only control, no
is in the repo), clients can choose `CF-Connecting-IP` themselves, so the tag
the "signed relay" actually comes from the attacker's input.

**Proof of execution.** The probe sends 140 different `cf-connecting-ip` values to
relays; gateway receives **120 different tags** — relay passes those headers
as identity, not `req.socket.remoteAddress`.

**Impact.** With the N10-02 as is, the impact is blocked by the global limiter relay
(120/minute). After N10-02 was fixed (per-client relay), this gap became
path to unlimited API buckets per request, because tags can
made up. This also contradicts the nginx/README comment that relays
"deliberately not accepting the identity that has been established by edge".

**Fixed.** Retrieve address from `req.socket.remoteAddress`; just use it
`X-Forwarded-For`/`CF-Connecting-IP` when the direct hop is a trusted proxy
(nginx loopback). In nginx, override the header explicitly:
`proxy_set_header CF-Connecting-IP $remote_addr;` for both relay blocks —
`$remote_addr` has been restored `real_ip` from the CF range.

**Test.** Send `cf-connecting-ip: 203.0.113.9` from non-proxy socket and
make sure the tag passed in is **not** the same as the tag for that header.

---

## N10-04 (Low, high confidence in mechanism) — N9-03 archive cycle only recognizes byte-identical states

**Concise.** The new guard compares the active state with the latest archive slot:

```ts
// web/src/lib/spqrState.ts:330-334
const newest = await loadEraState(sessionId, 0);
const unchanged = newest !== undefined && sameState(newest, current);
```

`sameState` compares `version` and the entire byte. New X3DH session always
produces a **different** initial state because the `authKey` is different. So
rotation after rotation without a single message v2 keeps writing the start state of the new era to
slot 0 and shifted the old era — exactly the churn that N9-03 wanted to stop.

**Proof of execution (original WASM, two eras without messages).**

```
initial state lengths 118 118 identical? false
archive slots after two no-traffic eras: 2
```

**Impact.** The "last three eras" can still shrink much faster in peers
which frequently re-handshakes, so the v2 message is delayed from the actual era
still relevant could lose its archives — the rest of N5-01 is narrow, isn't it
lose security. The new test only tests twice `stateBytes(1)` (state
identical), so he passed without proving the scenario on which he wrote his comments.

**Fix.** Save progress markers per era (e.g. generation/`updatedAt`
which is raised only when `send`/`recv` actually advances the state), then
rotation only if the current era has advanced. Alternative: archive only when
the active state is different from the last state **written for that era** (not
from slot 0).

**Test.** Two eras with different `authKey` and `states: []` should respectively
leaving **one** archive slot (an era that actually has traffic).

---

## N10-05 (Low, high confidence) — server suite red: wiring test still confirms `clientIpTag`

**Concise.** `server/src/middleware/rateLimiter.ts:24` now:

```ts
const secureKeyGenerator = (req: Request): string => clientRateLimitTag(req);
```

But `server/tests/ipKey.test.ts:77-79` still asserts the old form:

```ts
assert.match(limiter, /const secureKeyGenerator = \(req: Request\): string => clientIpTag\(req\)/);
```

**Bukti eksekusi.** `pnpm --filter nyx-server run test` →

```
✖ wiring limiter: keyGenerator memakai clientIpTag, bukan IP mentah
```

the only failure of the entire server suite.

**Impact.** CI job unit red on HEAD. This test is important (he took care not to
there is a raw IP that is the key limiter), so the fix is **update
assertion** to `clientRateLimitTag(req)` — not delete or loosen it.

**Fix.** Change the regex to `clientRateLimitTag\(req\)`, and add the assertion
that `clientRateLimitTag` prioritizes relay tags (already covered
`rateLimitIdentity.test.ts`).

**Test.** The test itself; run the server suite after the changes.
