# Pass 8 — New discoveries

Pass findings 1–7 were not repeated; see `10-delta.md` §A–B. All findings below
comes from fix pass 7 in the working tree and the path it uses.

---

## N8-01 (High, high confidence) — fix N7-02 throws `TypeError`; KT state is never saved

**Concise.** `deriveKtSearchIndexKey` calls libsodium as if it were a C API (writing to
output buffer), even though the JS binding returns `Uint8Array` and arguments
the first is **long**:

```ts
// web/src/lib/keychainDb.ts:49-53
const sodium = await import('@lib/sodiumInitializer').then((m) => m.getSodium());
const subkey = new Uint8Array(32);
sodium.crypto_kdf_derive_from_key(subkey, 1, 'nyx-kt01', masterSeed);
return subkey;
```

**Proof (executed, not concluded).** With `libsodium-wrappers@^0.8.4`
(package used `web/src/lib/sodiumInitializer.ts:2`, version in
`web/package.json:52`):

```
CALL AS IN CODE THREW: TypeError: subkey_len must be an unsigned integer
CORRECT CALL -> len: 32 bytes: [ 92, 148, 214, 134 ]
```

**Jalur kegagalan.**

1. `deriveKtSearchIndexKey()` always rejects → `ktSearchKeyRowId()`
   (`ktMonitoring.ts:116-119`) always rejects.
2. `saveKtState()` (`ktMonitoring.ts:148`) rejects **before** `put`, so no
   there are KT lines that can be written.
3. `checkBundleAgainstKeyTransparency` waits for `saveState(...)` inside `try`
   (`ktBundleProof.ts:635-643`); `TypeError` is not `KtVerificationError`, so
   captured block `catch` (`ktBundleProof.ts:739-750`) and mapped to
   `{ status: 'unavailable' }` + `lastUnavailableAt = now` → **any verification
   contact becomes `unavailable` and gets backoff**.
4. `runKtMonitorOnce` (`ktMonitoring.ts:309`) reject → `App.tsx:434-436` only
   `console.warn`; the loop stays alive but **never writes anything**, so
   rotation detection `keyVersion` (`changed`) never turns on.

**Why is the test green.** `ktMonitoring.test.ts:55` mocks the function that is actually broken:

```ts
deriveKtSearchIndexKey: vi.fn(async () => new Uint8Array(32).fill(7)),
```

There is not a single test that runs KDF with real libsodium, and
`tsc` passes because `getSodium()` is returned as a loose binding type.

**Impact.** KT anti-equivocation control is practically dead: no anchor
saved monitoring, no split-view/lock rotation detection, and UI
displays "unavailable" for each contact. This is functional regression
caused by a security fix, not an old bug.

**Perbaikan.** Pakai bentuk JS: `const subkey = sodium.crypto_kdf_derive_from_key(32, 1, 'nyx-kt01', masterSeed);`
(or `crypto_generichash(32, 'nyx-kt-index-v1', masterSeed)`). Add test
which calls `deriveKtSearchIndexKey` **no mock** and ensures 32 bytes
different for different masterSeed.

**Test that catches it.** Unit test at `keychainDb`/`ktMonitoring` that
initialize original sodium then `await expect(ktSearchKeyRowId(key)).resolves.toMatch(/^[0-9a-f]{64}$/)`.

---

## N8-02 (Medium, high confidence in mechanism) — OHTTP traffic shares one rate-limit bucket

**Concise.** Gateway calls API via loopback with fixed base URL:

```ts
// server/src/routes/ohttp.ts:42-43
const port = process.env.PORT ?? '4000';
const dispatch = options.dispatch ?? createLoopbackDispatcher(`http://127.0.0.1:${port}`);
```

The gateway also dumps the client identity headers (`cf-connecting-ip`,
`x-forwarded-for`, `x-real-ip`) before dispatch
(`packages/shared/src/ohttp.ts:430-449`). The result is `req.ip` in the API
`127.0.0.1`, and `clientIpTag` (`server/src/utils/clientIp.ts:60`) produce
**same tag for all users**.

`generalLimiter` (`server/src/middleware/rateLimiter.ts:33-41`) uses that tag
as a key with a limit of **300 requests / 15 minutes**, and installed **before**
`requireAuth` on routes KT (`server/src/routes/ktQuery.ts:110-117`), PIR, and
group sync.

**Impact.** All clients using OHTTP share one counter. One client who
Verify hundreds of contacts (one POST per contact, plus 6 hour monitor) can
depletes that bucket and makes other users receive 429 for group sync
and K.T. This is also a cheap DoS route: an attacker with a legitimate account can simply send
OHTTP requests until the loopback bucket is exhausted.

**Strengthened, not dampened.** Separate process relays do have their own limiters
(`server/src/ohttp/relayApp.ts:93-104`, default **120/minute per IP**), so one
clients can send up to 120 requests/minute. Because shared API buckets only
**300/15 minutes** one client continuously verifying contacts can spend
in ~2.5 minutes and blocks all other OHTTP users — the relay is rate limiting
per client, not an aggregate total.

**Fixed.** Key limiter for OHTTP lines based on existing identity
verified (e.g. `sub` OHTTP token) or forward the original IP tag
signed gateway (an internal header that clients can't spoof), isn't it
`req.ip` loopback. Minimal alternative: separate limiter per OHTTP route with
the bucket is much larger, and don't use `generalLimiter` together.

---

## N8-03 (Low, high confidence) — logging out clears the TOFU KT pin, so the pin is only valid for one session

**Concise.** Fix N7-04 adds account state cleanup on logout:

```ts
// web/src/store/auth.ts:873-878
const { clearKtStates } = await import('../lib/ktMonitoring');
const { clearKtConfigPin } = await import('../lib/ktConfigPin');
await clearKtStates().catch(() => {});
await clearKtConfigPin();
```

`clearKtConfigPin()` removes the only trust anchor of the KT configuration
(`ktConfig`), which according to `docs/34` prevents the server from exchanging verification keys.
After logging out, the next login performs TOFU again: `commitKtConfigPin`
writes whatever configuration the server presents **after** the proof is signed
with the key itself.

**Impact.** The "server window swaps `signatureKey`/`auditorKeys` when the user
logout” is not detected — the next proof is valid against the replacement key, and
no old pins to compare. Cross-session down protection
becomes per-session. For accounts that log out frequently (e.g. shared devices), this
weakening the exact property that N7-02/N7-04 is intended to protect.

**Fix.** Don't delete pins; **scope per account** (row id = `HMAC(userId)`
or keep `userId` in a sealed value and reject pins belonging to other accounts).
That way cross-account isolation is achieved without losing TOFU continuity.

---

## N8-04 (Low, medium confidence) — OHTTP fallback swallows valid errors and resends the query to the server

**Concise.** `defaultFetchProof` falls into the cookie path for **all** responses
non-2xx and all transport failures:

```ts
// web/src/lib/ktBundleProof.ts:369-382
if (result.status >= 200 && result.status < 300) {
  response = JSON.parse(...);
} else {
  console.warn(`[OHTTP] Search KT dijawab HTTP ${result.status}, memakai jalur langsung`);
}
...
response ??= await api<ProofResponse>('/api/keys/kt/search', { method: 'POST', body });
```

**Dampak.**

- `404 KT_NOT_FOUND` (contact not yet in log) is a **legitimate** answer from
  KT service, but treated as OHTTP failure → second request passed
  cookie, so that the contact hash still reaches the server for each contact
  not registered yet, and request fees are double.
- If OHTTP fails due to misconfiguration (pin changed, token rejected), the client
  **quietly** down the path of leaking metadata; just `console.warn`,
  no metrics/banners, so operators don't know privacy protection is off.

**Fix.** Fallback only for transport/5xx failures, not 4xx;
report degradation via structured metrics/logs (and consider banners
"private mode is off").

---

## Note: N7-01 status after fix

Fix moves hash to body of POST and adds OHTTP allowlist
(`packages/shared/src/ohttp.ts:396-398`, `server/src/routes/ktQuery.ts:110-117`),
which **eliminates leaks in URL/log/edge**. But the server still accepts
`userId` (OHTTP token) + hash in body — `server/src/utils/ohttpToken.ts:17-18`
states itself that the token hides the IP, not "account X looks for Y".
So the goal "the server cannot reconstruct the social graph" **has not been achieved**;
what is covered is the log/URL layer. Severity remains Medium, **PARTIAL** status.
