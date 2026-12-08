# Pass 9 — Verify fix pass 8 (commit `0a8a2e2b` and `09bc7d04`)

## N8-01 — KDF KT throw: **CLOSED (executed)**

The final code uses the correct form of JS
(`web/src/lib/keychainDb.ts:49-53`):

```ts
const subkey = sodium.crypto_kdf_derive_from_key(32, 1, 'nyx-kt01', masterSeed);
```

Probe with `libsodium-wrappers@^0.8.4` (package used by app):

```
fixed call -> len 32 nonzero true
deterministic true
differs per seed true
64-byte seed -> THREW: invalid key length
16-byte seed -> THREW: invalid key length
31-byte seed -> THREW: invalid key length
```

So the real path works, and `masterSeed` which is not 32 bytes fails **noticeably**
(instead of writing zero index). `masterSeed` is created `randombytes_buf(32)`
(`web/src/workers/crypto.worker.ts:690`), so that size is indeed the contract.
`ktSearchIndexKey.test.ts` (5 tests) uses real sodium, not mock — regression
the same one can't escape again.

## N8-02 — shared bucket limiter: **CLOSED for tokenized traffic, OPEN for anonymous paths**

`clientRateLimitTag` (`server/src/utils/clientIp.ts:63-76`) gives one bucket per OHTTP
token subject; `rateLimitIdentity.test.ts` proves it (two tokens different from the
same loopback IP → different bucket). But the KT proof route is now anonymous and the
client sends `withToken: false` (`web/src/lib/ktBundleProof.ts:396`), so that path
still falls to the tag `127.0.0.1`. That's **not** a regression of the N8-02
mechanism, but rather a loophole opening: recorded as **N9-01**.

## N8-03 — TOFU pin cleared on logout: **CLOSED**

Pin has PK per account (`web/src/lib/ktConfigPin.ts:129-131`), logout is not
deleted it (`web/src/store/auth.ts:873-877` just commented, without
`clearKtConfigPin`), and `clearKtConfigPin` delete all rows only for
rotation/wipe. `ktConfigPinScope.test.ts` (5 tests) lock: pin persists after
log out, account B does not read pin A, without account ID there is no read/write.
Remaining new side effects: N9-02 (unknown account treated
as “not pinned yet”).

## N8-04 — OHTTP fallback swallows 4xx: **CLOSED**

4xx now fail-closed + structured logs; fallback only for transport/5xx
(`web/src/lib/ktBundleProof.ts:400-427`). Consequence checked: `404 KT_NOT_FOUND` no longer resends the hash to the server, and the verdict remains
`unavailable` (not `mismatch`), so it doesn't block send. Degradation still
**log-only** (`console.warn`), not yet metric — logged as a limit, right
findings.

## N5-01 — cross-era v2 message: **CLOSED (proven by real WASM)**

`rotateSpqrStateForNewSession` flushes the debounce, shifts the FIFO three slots,
then deletes the active row (`web/src/lib/spqrState.ts:304-330`);
`decryptSpqrMessage` tried active era then every archive and **didn't** save
archive era state to the active line (`web/src/utils/crypto.ts:527-575`).

I tested the hypothesis that a read-only archive would fail to open the **second** message
from the same era (because the normal state is advanced each message). Probe with
`spqr.wasm` asli:

```
n=2  ok,ok
n=3  ok,ok,ok
n=5  ok,ok,ok,ok,ok
n=10 ok×10
n=20 ok×20
n=40 ok×40
reverse n=6 ok×6
```

All message keys match, including **reverse order**. This means braid makes
each message can be opened from the same era state without advancing first —
my hypothesis was wrong, and a read-only archive was indeed sufficient for pending messages
many at once. The only remaining real risk is rotational churn (**N9-03**).

## N7-01 — server knows account→hash: **CLOSED**

`POST /api/keys/kt/search` anonymous (`server/src/routes/ktQuery.ts:120`, without
`requireAuth`), the client sends without cookies
(`web/src/lib/ktBundleProof.ts:363-371`, `credentials: 'omit'`) and without tokens
in the envelope. Gateway does not require tokens (`server/src/ohttp/gateway.ts` —
`injectedAuthorization` optional), allowlist contains `POST /api/keys/kt/search`
with a 4 KB body limit (`packages/shared/src/ohttp.ts:398`, `:409-410`), and GET
`/search` remains authenticated (`server/src/routes/ktQuery.ts:129`).

Oracle enumeration does not increase: registration already answered `409 Username already taken` (`server/src/routes/auth.ts:354`), and the KT log evidence is indeed data
public. What remains: Requester IP visible without OHTTP (documented), and
N9-01 for OHTTP line.

## Five re-challenged "Verified-OK" claims

1. **OHTTP tokens for allowlist only** — persist. `isOhttpScopeRequestAllowed`
   uses method+path pairs; 18 tests `ohttp.test.ts` passed.
2. **State KT fail-closed** — survived, and now **actually writes**: 39/39
   tests (including original KDF) and 100/100 KT/Dexie tests passed.
3. **Per account pin isolation** — persists (5 tests + code).
4. **Era archives never promoted** — survive; probe 40 messages
   indicates the active row has not changed and the archive does not need to be advanced.
5. **CSRF exception only without session cookies** — not changed by this commit;
   `hasSessionCookie` still includes `at`/`rt`/`embed_at` (`server/src/app.ts`).

## Working tree notes

One change has not yet been committed: `web/src/lib/__tests__/ktMonitoring.test.ts`
increased the "no ready state" test timeout to 20 s (dynamic import of KT graph
takes 4.5–5 sec). No assertions are relaxed; the same test passed
(9.6 sec) on this pass.
