# Pass 8 — Perbaikan

Date: 2026-11-02. Base: `dd1426be` + fix pass 7 in working tree (yet
committed during audit). Findings: `20-findings.md`; verification fix pass 7:
`30-verify-fixes.md`.

All four findings of pass 8 are closed. **N5-01** (braid era archive) and **N7-01** (proof
KT without an account) will also be closed at the continuation of this pass.

## N8-01 (High) — KDF libsodium API error; KT state is never saved

**Fixed.** `web/src/lib/keychainDb.ts` — `deriveKtSearchIndexKey` uses
correct JS form:

```ts
const subkey = sodium.crypto_kdf_derive_from_key(32, 1, 'nyx-kt01', masterSeed);
```

Previously the arguments were structured like API C (`(subkey, 1, ctx, key)`), so that
binding melempar `TypeError: subkey_len must be an unsigned integer`. `ctx`
remains 8 characters and `masterSeed` 32 bytes (`randombytes_buf(32)` in
`crypto.worker.ts`). The result length is checked (32 bytes) and the failure is fixed
`AtRestSealUnavailableError` so that the KT write path remains fail-closed.

Recovered chain effect: `ktSearchKeyRowId` → `saveKtState` can write,
`checkBundleAgainstKeyTransparency` no longer maps to `TypeError`
`unavailable`, and `runKtMonitorOnce` again store anchor/`keyVersion`
(rotation & split-view can be detected).

**Guard.** `web/src/lib/__tests__/ktSearchIndexKey.test.ts` (5 tests) wear
libsodium **real** (no mock `deriveKtSearchIndexKey`):
deterministic, 32 bytes, different for different seeds, throws on vault
locked, and PK line KT 64 hex which is not a raw search key. The old test remains
green because it mocks this function — which is why this regression passes.

## N8-02 (Medium) — all OHTTP traffic shares one rate-limit bucket

**Perbaikan.** `server/src/utils/clientIp.ts` menambah `ohttpTokenSubjectTag` +
`clientRateLimitTag`; `server/src/middleware/rateLimiter.ts` wears
`clientRateLimitTag` as `keyGenerator` general limiter.

- Requests that carry a valid OHTTP token (`scope: 'ohttp'`, signature
verified) given bucket `pepperedIdentifier('ohttp-sub:<id>')` → **one
one bucket account**, even though they all arrived from `127.0.0.1`.
- No OHTTP token (session cookie, corrupted/expired token, non-OHTTP path)
  the behavior is **unchanged**: the IP tag is peppered as before.
- Fixed HMAC pepper tags, not raw userIds, so Redis snapshots don't load
  register account (fixed WS-H criteria).

Defensible limits: an attacker cannot select another account's bucket without
the signature is valid, and the invalid token remains rejected `requireAuth` after
limiter. Separate relays still have their own per-client IP limiters
(`relayApp.ts`, default 120/menit).

**Guard.** `server/tests/rateLimitIdentity.test.ts` (4 tests): two tokens →
different buckets; same token from different IP → same bucket; session token/corrupted →
return to IP tag; non-OHTTP traffic remains per IP. Registered in
`server/package.json`.

## N8-03 (Low) — logout clears TOFU KT pin

**Fixed.** Pins now **PK per account** (`ktConfigPinRowId(userId)` =
`kt-config:<userId>`) and **not deleted on logout**
(`web/src/store/auth.ts` only clears state monitoring).

- `loadKtConfigPin` / `saveKtConfigPin` retrieve account id from auth store; without
  both account ids don't read/write anything (no cross-account pins).
- `clearKtConfigPin` persists for intentional key rotation/wipe, and
  delete **all** rows of pins (one account cannot "reset" another account's pins
  via this route).
- Consequences: the same account maintains cross TOFU continuity
  logout→login, while account B on the same device never inherits
  pin A. Legacy line `kt-config` (one global line) intentionally not read: ia
  can't be proven to belong to any account, so old users do TOFU
  ulang **sekali**.

**Guard.** `web/src/lib/__tests__/ktConfigPinScope.test.ts` (5 tests): pin
persists after logging out, other accounts don't read it, without an account id it doesn't exist
read/write, and `clearKtConfigPin` deletes all rows.

##N8-04 (Low) — OHTTP fallback swallows valid 4xx and leaks hashes

**Fix.** `web/src/lib/ktBundleProof.ts` — `defaultFetchProof` differentiate
three classes of envelopes results:

| OHTTP Results | Action |
|---|---|
| 2xx | used |
| 5xx | fallback to direct path + log `kt.ohttp-degraded` |
| transport disruption | fallback to direct path + log `kt.ohttp-degraded` |
| 4xx (e.g. `404 KT_NOT_FOUND`) | **no fallback**, log `kt.ohttp-degraded`, throw → verdict `unavailable` |

It used to be that all non-2xx were resent via a cookie, so the contact hash was **not yet
registered** still reaches the server on every try — exactly as intended
prevented by OHTTP — and multiple requests. Structured logs (not `console.warn`
off) makes privacy degradation visible to operators.

## N7-01 — proof of KT without account (from pass 7)

**Fix.** `POST /api/keys/kt/search` no longer uses `requireAuth`, and
client takes proof **without credentials**:

- `server/src/routes/ktQuery.ts` — route POST `/search` uses
  `ktProofLimiter` (separate store `rl:ktproof:`, 240/min per IP) and not
  reading session. Other routes (`/monitor`, `/config`, `/head`, `/distinguished`,
  and the old GET `/search`) remains authenticated because it's not a contact lookup.
- `web/src/lib/ktBundleProof.ts` — `fetchKtProofAnonymously` uses
  `credentials: 'omit'` (no cookies, Authorization, or CSRF) for path
  direct, and `ohttpFetch(..., { withToken: false })` for the envelope path.
  The server therefore never accepts the account→hash pair.

**Why this closes the findings.** Pass 7 simply moves the hash from the URL to the body;
route still reads session cookies, so the server still knows "account X requested hash Y"
— exactly what is reconstructed into a social graph. Full anonymity required
blind credentials or PIR; KT log evidence is public data, so more paths
cheap and correct is to stop sending IDs altogether.

**Still limits** (documented in `docs/34` §34.7): no OHTTP
the server still sees the requester's IP (account anonymity, not network), and requests
anonymous via OHTTP sharing one loopback bucket `ktProofLimiter`; fixed relay
limit to 120/minute per client and that bucket is no longer used group sync/PIR.

**Guard.** `server/tests/ktQuery.test.ts` locks that POST `/search`
using `ktProofLimiter` without `requireAuth`, while other KT routes remain
terautentikasi.

## N5-01 — SPQR braid era archive (from pass 5)

**Fix.** The v2 line now has era archives like v1:

- `web/src/lib/spqrState.ts` — `rotateSpqrStateForNewSession(sessionId)`
flushes writes that are still waiting for debounce, shifting the active state to
  `#era_0..2` (three-slot FIFO, sealed `ENC1:`), then deletes the active row.
  `loadArchivedSpqrStates()` returns the newest era first.
- `web/src/utils/crypto.ts` — new session colon (sender `A2B` and receiver
  `B2A` in `messagePipeline.ts`) calls rotate, not delete.
- `decryptSpqrMessage` tried the current era state first; if the frame is rejected, he
  try every archive era. Archive state is **not** saved forward and not
  promoted — writing it to the active line will roll back the braid era
  now. Without a matching era, a current era error is thrown (cause
  most likely), not the final archive error.

**Guardian.** `spqrState.test.ts` (+6 tests) and `spqrEraArchive.test.ts` (2 tests)
with real WASM module: era 2 state rejects era 1 frames, era 1 archives
produces the same message key as the sender, and the active row does not
changed after decryption of the archive.

## Checks executed

| Check | Results |
|---|---|
| `npx tsc --noEmit` (server) | **exit 0** |
| `npx oxlint src/utils/clientIp.ts src/middleware/rateLimiter.ts` | **0 error**, 0 warning |
| `tsx --test tests/rateLimitIdentity.test.ts tests/ohttp.test.ts` | **22 tests, 22 passes** |
| `npx tsc --noEmit` (web) | **exit 0** |
| `vitest run` ktSearchIndexKey + ktConfigPinScope + ktBundleProofV2 | **16 tests, 16 passes** |
| `tsx --test` ktQuery + ohttp + searchRateLimit (after N7-01) | **35 tests, 35 passes** |
| `vitest run` 5 SPQR files (after N5-01) | **48 tests, 48 ​​passes** |

Not run: E2E, fuzz, `cargo test`, Go KT test, drill, DR oracle, entire
vitest web suite (only files are touched).

## Still open (residual)

N7-01 and N5-01 **closed** — see section above. What remains is not a patch:

| ID | Status | Notes |
|---|---|---|
| CSP `style-src 'unsafe-inline'` | Open, deliberate | Not a script execution vector. |
| Race single-active-device sidecar | Not verified | Heritage pass 4. |
