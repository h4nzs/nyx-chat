# Pass 12 — Verify fix pass 11 (commit `666f37c5`)

## N11-01 — two era archive tests failed: **CLOSED**

Not by loosening the assertion: a fixture that represents the era of traffic
returned archived because the default changed (N11-02), and the new behavior was locked
third test:

```ts
// web/src/lib/__tests__/spqrEraArchive.test.ts
it('era baru tanpa lalu lintas tidak menggeser arsip (advanced: false)', …)
```

Bukti: `vitest run spqrEraArchive spqrState clientVersion ktMonitoring` →
**49/49 pass** (era archive 3/3, spqrState 19/19). On pass 11 this file is red
`expected [] to have a length of 1` and `… of 3`.

## N11-02 — default `advanced` leads to era loss: **CLOSED**

```ts
// web/src/lib/spqrState.ts:199-202
// Sticking: a step already advanced should not be "undone" …
advanced: input.advanced !== false || existing?.advanced === true,
```

The default is now conservative (archived era), and the only way is to bypass the archive
is explicit `advanced: false`. Two new tests lock both directions, incl
"save without bookmarks is considered advanced: old eras remain archived"
(`spqrState.test.ts:299-328`). No production authors set `false`
(`utils/crypto.ts` remains `true`), so production behavior does not change and
the new summoner cannot quietly throw away the era.

## N11-03 — `docs/33` claims red test results: **CLOSED**

`docs/33-spqr-wasm.md:449-467` now calls the correct number (**zero** slot
for the two eras marked `advanced: false`; the advanced era shifts to
`[baru, lama]`), describes the conservative default, and names the file + test case
(`spqrState.test.ts`, `spqrEraArchive.test.ts`) instead of free summary. Number
it matches the test which is now green.

## N11-04 — start relay warning conflicting with selfhost: **CLOSED**

```ts
// server/src/ohttp/relay.ts:44-52
const gatewayHost = … new URL(gatewayTarget).hostname …
const gatewayOnLoopback = LOOPBACK_BINDS.has(gatewayHost);
// :120-129
if (trustedProxies.length === 0) {
  if (gatewayOnLoopback) console.log('… kosong: benar untuk selfhost …');
  else console.warn('… setel alamat/CIDR nginx …');
}
```

The selfhost profile (gateway `127.0.0.1`) no longer redirects to a denied value
`verify-boot.sh`; the warning only appears for real network hops. The rest
not tested: gateway URL of the form `http://[::1]:4000/...` — `hostname` in
`URL` returns `[::1]`, and the code has removed the square brackets, so it's in
`LOOPBACK_BINDS`.

## N11-05 — IPv6 CIDR silently ignored: **PARTIALLY CLOSED**

The 128-bit comparison is correct and the probe confirms:

```
v6 cidr fd00::/8            -> fd00::5      (header used)
v6 cidr fe80::/10           -> fe80::1      (header used)
fd00::/129                  -> reported as "prefix /129 tidak sah untuk IPv6"
172.16.0.0/33               -> reported as "… IPv4 (0–32)"
```

But the new validator has a hole that makes the claim “entry cannot be parsed
reported" is not entirely true:

```
invalidTrustedProxyReason('10.0.0.0/')  -> null   (treated as valid)
invalidTrustedProxyReason('fd00::/')    -> null   (treated as valid)
ohttpClientAddress(..., ['10.0.0.0/'])  -> uses CF-Connecting-IP
```

`Number('') === 0`, and `proxyMatches` return `true` for prefix `0`.
So a seemingly legitimate mis-set turns into a “trust all hops” — effect
which is the same as N10-02/N10-03. Details: **N12-01**.

## N11-06 — oracle interop timeout when Go cache cold: **CLOSED**

`web/src/lib/__tests__/x3dhOracleInterop.test.ts:56` sets `INTEROP_TIMEOUT_MS = 180_000` and used both tests (`:152`, `:180`); nothing skipped test. Full web
suite pass, so this limit is sufficient on this machine. `go run . -check` in
`tools/dr-oracle` also passes ("oracle vector identical to regeneration
results").

## Five re-challenged "Verified-OK" claims

1. **CSRF exception only without session cookies** — persisted.
   `server/src/app.ts:430-452`: allowlist only `/api/pir/query`+
   `/api/keys/kt/search`, and `hasSessionCookie` check `at`/`rt`/`embed_at`;
   if there are cookies, `doubleCsrfProtection` still runs.
2. **KT state is written only after verification** — persists, including sequence
   new: `monitorKeyTransparency` checks `planKtMonitor` then `resolveConfig`
   before `runKtMonitorOnce`, and `saveState` is only called after
   `verifyMonitor` success (`ktBundleProof.ts:720,863-882`). Nothing
   writing state in the early return path.
3. **OHTTP allowlist remains narrow** — persist. `routes/ohttp.ts` wears
   `config.allowlist` for dispatch, and 24/24 test (including "a target outside the
   allowlist is answered with an encrypted 403") pass.
4. **Guard capability admin fail-closed** — bertahan.
`server/src/utils/adminCapability.ts:38-46` returns `false` for the hash
   NULL/empty, and `requireAdminCapability` use timing-safe comparisons
   against SHA-256 tokens (not raw tokens).
5. **Session cookies from a single source** — persist. `authCookieOptions()` is used
   `setAuthCookies` and `clearAuthCookies` (`sessionUtils.ts:21-44`) with
   Same `path/httpOnly/secure/sameSite/domain`.

## Full suite (first time green in this series of audits)

```
Test Files  137 passed (137)
     Tests  1136 passed (1136)
```

This is **with** two uncommitted files (`api.ts` + `clientVersion.test.ts`).
Without both, HEAD `666f37c5` still fails one test
"CLIENT_VERSION_REQUIRED differentiated from too-old" (pass 11 measures it in HEAD;
code `getCsrfToken` in HEAD has not reported 426). See **N12-02**.
