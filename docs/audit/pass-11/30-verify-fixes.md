# Pass 11 — Verify fix pass 10 (commit `0c337be9`)

## N10-01 — KT monitor throws before knowing there is a job: **CLOSED**

The code now plans ahead:

```ts
// web/src/lib/ktBundleProof.ts:863-866
const states = deps.states ?? (await loadKtStates());
if (planKtMonitor(states) === null) return { checked: 0, changed: [] };

const resolved = await resolveConfig(deps.fetchConfig ?? defaultFetchConfig);
```

`planKtMonitor` returns `null` if there is no row with
`monitoringData` + `distinguishedTreeHead` (`ktMonitoring.ts:248-256`), so
tick without work no longer reads config — fail-closed N9-02 remains intact
for paths that actually verify (config is resolved **before**
`runKtMonitorOnce`).

Two things I check as candidates for regression:

1. **Gossip anchor also missed.** `refreshKtAnchor` is at the end of the function
   (`:883`), so early returns pass through it. This is **not** a loss: path
   contact verification has refreshed the anchor if it doesn't already exist
   (`ktBundleProof.ts:733`, `if (!getLocalAnchor()) await refreshKtAnchor(...)`)
and the monitor loop in App only runs after 30 sec. No findings.
2. **The guard test.** `ktMonitoring.test.ts` passes on this pass (part of
   40/42), including the new assertion `fetchConfig` is not called.

## N10-02 — two other OHTTP limiters: **CLOSED**

- Gateway: `keyGenerator: (req) => clientRateLimitTag(req)`
  (`server/src/routes/ohttp.ts:71-77`).
- Relay: `keyGenerator` = `relayClientTag(internalToken, clientAddress(req))`,
or `addr:<alamat>` without token (`server/src/ohttp/relayApp.ts:113-130`);
  Raw addresses do not enter the store.
- **The most likely gap that makes this fix just pass the test**: tags only
  trusted if the API process holds an internal token. `app.ts:413` called
  `setOhttpInternalToken(ohttpConfig?.internalToken)` and
  `config.ts:112-126` derives the token from `OHTTP_INTERNAL_TOKEN` or HMAC
  `JWT_SECRET`, so in production the tag is completely trusted (`on` mode).
- Proof of execution (new test, real router + real `express-rate-limit`, passed
  on this pass server suite):
  - gateway, 140 requests alternating two valid tags → **0** 429 responses;
  - gateway, one tag 121 requests → exactly **1** 429, at index 120;
  - relay, 140 different client addresses from loopback → **0** 429;
  - relay, one address 121 requests → **1** 429 at index 120.

Consequences that still apply (not a new finding): if
`OHTTP_INTERNAL_TOKEN` is not set in any of the processes, the tag becomes
`no-token`/`untrusted` and return buckets per loopback address. It looks on
`nyx_ohttp_client_tag_total` metrics + alerts/dashboard added commit
this; his behavior is documented, not secretive.

## N10-03 — `CF-Connecting-IP` unconditionally trusted: **CLOSED**

- `ohttpClientAddress` uses `req.socket.remoteAddress` first, and
  header is only used if the direct hop matches `OHTTP_TRUSTED_PROXIES`
  (default `127.0.0.1`/`::1`) — `clientTag.ts:127-152`. `X-Forwarded-For` fixed
  not used.
- nginx overwrites headers in **six** blocks (`ops/nginx/nyx.conf:196,214,228,364, 382,396`) with `$remote_addr` from `real_ip`, and `real_ip` right now
  trust cloudflared loopback (`set_real_ip_from 127.0.0.1; ::1;` in context
  `http`, `:70-75`).
- **Weakened pass 10 premise**: both `server` are just `listen 127.0.0.1:3000`
  (`:79`, `:244`), so "direct reachable origin" means local process in
  host itself — is already within the trust boundaries (comment config
  call it). Fixed finding value: no override, client post header
  forwarded as is via cloudflared.
- New test `ohttpClientAddress` (peer non-proxy, loopback, CIDR container)
  pass. The gaps that the test does not cover: **IPv6 CIDR** — see N11-05.

## N10-04 — braid archive only recognizes byte-identical states: **BY DESIGN, INERTIA IN PRODUCTION**

Mechanism installed correctly:

- sealed line holds `a` (`spqrState.ts:104-125`), an old reader without the
  marker treats it as `advanced: true` (`:137-152`);
- `saveSpqrState` saves bookmarks and cannot be "undone" written
  next in the same era (`:167-200`);
- `rotateSpqrStateForNewSession` only shifts FIFO if `current.advanced`
  (`:331-360`);
- both real authors mark `true` (`utils/crypto.ts:470`, `:574`).

But two findings changed the value of his claim:

1. **The state cannot be achieved via production.** `grep -rn "saveSpqrState(" web/src` → only two callers, both `advanced: true`. There are no paths
   which stores the "era start state" without the ratchet step: the new v2 state exists
   after `encrypt`/`decrypt` is successful. This means that every line is produced
   there's already `advanced`, so the rotation **always** archives like that
   before N9-03 — churn measured pass 10 was from probe/test writing
   initial state directly, not from `utils/crypto.ts`. (N11-02)
2. **Two current era archive tests are red** because the fixture writes the era state
   no marker: `spqrEraArchive.test.ts:138` → `expected [] to have a length of 1`; `:187` → `expected [] to have a length of 3`. Suite web merah → CI
   unit merah. (N11-01)

## N10-05 — red server suite: **CLOSED**

`server/tests/ipKey.test.ts:77-79` confirms `const secureKeyGenerator = (req: Request): string => clientRateLimitTag(req)`, and does not relax other assertions
(`doesNotMatch(/ipKeyGenerator\(cfAwareClientIp/)` still exists). `pnpm --filter nyx-server run test` **exit 0** on this pass.

## Five re-challenged "Verified-OK" claims

1. **CSRF exception only without session cookies** — persisted.
   `hasSessionCookie` includes `at`/`rt`/`embed_at` and the exception is only for
   `/api/pir/query` + `/api/keys/kt/search` (`server/src/app.ts:430-452`).
2. **State KT written only after verification** — persist. `runKtMonitorOnce`
   call `saveState` after `verifyMonitor` (`ktBundleProof.ts:711-724`);
   monitor wrapper just adds early return before config, nothing
   writing state there (`:863-885`).
3. **OHTTP allowlist remains narrow** — persist. Entire `ohttp.test.ts` (20+ tests,
   including new limiter test) passed on this pass server suite.
4. **Relay tags cannot be created without an internal token** —
   `trustedRelayClientTag` verifies the token with `timingSafeEqual` and
   tag shape before use (`clientTag.ts:63-72,176-190`); gateways too
   remove header claim from inside envelope (test passed). Endure.
5. **Nginx/`real_ip`** trust limits — persist with the note: trust
   loopback means a local process can fabricate `CF-Connecting-IP`, but
   local processes can already call `127.0.0.1:4000` directly; second `server`
   just listen loopback. Not a real surface extension.

## Full web suite execution log (first time in audit series)

```
Test Files  3 failed | 106 passed (109)
     Tests  4 failed | 943 passed (947)
```

Fourth failure:

| Test | Cause | Status |
|---|---|---|
| `spqrEraArchive` "old era frames … open from era archives" | fixture without `advanced` → empty archive | **regression of this commit** (N11-01) |
| `spqrEraArchive` "FIFO restricted archive…" | idem | **regression of this commit** (N11-01) |
| `clientVersion` "CLIENT_VERSION_REQUIRED differentiated from too-old" | `CSRF_UNAVAILABLE`, `status: 0` | **pre-existing** — fails also on `bfca57c7` (worktree bisect) |
| `x3dhOracleInterop` "ratchet + two-way AEAD" | timeout 60 sec (cold Go build) | environment — pass itself in **11 sec** after warm cache (N11-06) |
