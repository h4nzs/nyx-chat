# Pass 10 — Perbaikan

Five findings `20-findings.md`. No findings of passes 1–9 being reopened, except
regression which was introduced in pass 9 (N10-01, N10-04).

## N10-01 — KT monitor throws before knowing there is a job: **CLOSED**

**Root of the problem.** N9-02 creates `resolveConfig` fail-closed for pin
`unknown-account`/`unreadable`. `monitorKeyTransparency` meresolusi config
**before** checking the state list, so tick 6 hours when the account has not been hydrated
(boot, after logout) always throws and fast path `{checked:0}` never
achieved — existing test `ktMonitoring` is red.

**Fixed.** `web/src/lib/ktBundleProof.ts` plans ahead
(`planKtMonitor(states)`); if there is no ready state, it returns
`{checked:0, changed:[]}` without reading any config at all. State is read once
and passed to `runKtMonitorOnce` (not loaded twice). Fixed fail-closed
intact on the path that actually verifies: config remains resolved (and
throws for unreadable pin) before a single byte is sent.

**Test.** `ktMonitoring.test.ts` now also locks `fetchConfig` **no**
called for case `states: []` — the old assertion only checks `fetchMonitor`,
so that the wrong sequence can escape if the config happens to be read.

## N10-02 — two other OHTTP limiters still one global bucket: **CLOSED**

**Root of the problem.** `ohttpLimiter` gateway (`routes/ohttp.ts`) and limiter relay
(`ohttp/relayApp.ts`) doesn't have `keyGenerator`, so uses `req.ip`: gateway
called relay via loopback and relay called nginx without XFF — one counter
120/minute for all clients. Probe pass 10: 429 first in request #121 even though 140
different clients.

**Perbaikan.**

- Gateway: `keyGenerator: (req) => clientRateLimitTag(req)` — urutan tag relay →
OHTTP token subject → IP, same as API limiter (`middleware/rateLimiter.ts`).
- Relay: `keyGenerator` = `HMAC(OHTTP_INTERNAL_TOKEN, alamat klien)` if token
  there is (the key in the relay memory is not a raw address), besides the client address.
  Address taken from `ohttpClientAddress` (see N10-03).

**Test.** `ohttp.test.ts` running **real** router with
Real `express-rate-limit`: 140 requests alternating between two valid → zero tags
429 (was 429 in #121), while one tag still gets 429 right on request
121st; the same thing for a relay with 140 different client addresses and one client
which sent 121 requests.

**Limit.** The 120/minute figure is not changed. Tags remain identity **per address**, right
per account; multiple accounts on one IP share a bucket.

## N10-03 — relay trusts `CF-Connecting-IP` from header: **CLOSED**

**Root of the problem.** `ohttpClientAddress` reads `cf-connecting-ip` without reservation.
nginx only sets `Host` for the relay block, so other client headers are passed
what it is; clients that reach the origin directly (bypass Cloudflare) can
select tags — namely unlimited API buckets after N10-02.

**Fix.** `ohttpClientAddress(req, { trustedProxies })` now:

1. fetch the **socket** address first (not `req.ip` which is already affected
   trust-proxy/XFF);
2. use `CF-Connecting-IP` only when the direct hop is on
   `OHTTP_TRUSTED_PROXIES` (CSV of IPv4 addresses or CIDR; default loopback);
3. Otherwise it uses a socket address, and `X-Forwarded-For` remains unused.

`OHTTP_TRUSTED_PROXIES` is resolved in the relay process (`relay.ts`, with notes
at start if empty) and in the API process. `ops/nginx/nyx.conf` override
`CF-Connecting-IP $remote_addr` (restoration result `real_ip`) in **second** block
relay and **second** block `/api`, so the value passed is not a header
client delivery.

**Test.** Unit case: non-proxy peer that sends header → socket address
used; peer `::ffff:127.0.0.1` → header used; `172.18.0.5` is just unbelievable
if `172.16.0.0/12` is specified. Relay test 140 different addresses depending on
this rule (no trust, everything goes to the nginx address).

**Limit.** The proxy list is an operator configuration: deploy nginx-in-container
**required** fill in `OHTTP_TRUSTED_PROXIES` (eg. `172.16.0.0/12`), otherwise
all clients again share one bucket. This is stated through the start warning
and `.env.example`, not guessed silently.

## N10-04 — archive cycle only recognizes byte-identical states: **CLOSED**

**Root of the problem.** N9-03 compares the active state with archive slot 0. Initial state
the new X3DH session is always different (`authKey` is different), so two eras without a fixed message
takes up two slots — the churn that N9-03 wants to stop is still occurring (probe: 118 B
different, 2 slots).

**Fixed.** The state line stores marker `advanced` (field `a` in JSON
sealed). `saveSpqrState({ advanced: true })` only uses the ratchet step
real in `web/src/utils/crypto.ts` (encrypt and decrypt); early state of the era no
set it (default `false`) and the marker sticks in one era.
`rotateSpqrStateForNewSession` archives **only** the `advanced` era; era without
v2 traffic is removed without shifting the FIFO, and the marker is carried over during the slot
shifted. Old rows without the `a` field are considered ever advanced (conservative: better
saves eras that may contain traffic).

**Test.** `spqrState.test.ts`: two eras with **different** initial states and without

and `advanced` are also saved/read.

**Limit.** The marker is a signal from the caller, not a cryptographic proof: path
New users who write state without `advanced: true` will lose their chance
archived. Because only two callers (both ratchet steps) and both
locked in this test, the risks are narrow — but should be kept in mind when adding lanes
write a new state.

## N10-05 — red server suite: wiring test confirms old name: **CLOSED**

**Fixed.** `server/tests/ipKey.test.ts` confirmed `secureKeyGenerator = (req: Request): string => clientRateLimitTag(req)`. The assertion is **strengthened**,
not relaxed: the same test remains conclusive
`ipKeyGenerator(cfAwareClientIp(...))` is not used outside of `clientIpTag`, and
limiter `/api` on `app.ts` still uses the HMAC tag (`clientIpTag`) — that limiter
only applies to non-`/api` paths, so the relay tag is not relevant there.

**Test.** `npx tsx --test tests/ipKey.test.ts` green; server suite returned 0 failed
for files executed this pass.

## Executed check

| Check | Results |
|---|---|
| `npx tsc --noEmit` (server) | **exit 0** |
| `npx tsc --noEmit` (web) | **exit 0** |
| `npx oxlint` modified file | **0 errors** |
| `tsx --test` ipKey + ohttp + rateLimitIdentity + envExample | **41/41 lulus** |
| `vitest run` spqrState + ktMonitoring | **29/29 lulus** |

Not run: E2E Playwright/WebTransport, fuzz framing, 58 Go KT tests, drill
DR/restore KT, DR oracle, full web vitest suite, real load probe bypass
nginx/Cloudflare, as well as `cargo test` (no Rust changes in this pass).
The `ops/nginx/nyx.conf` change has also not been tested with `nginx -t` — that file
local processing is not used.
