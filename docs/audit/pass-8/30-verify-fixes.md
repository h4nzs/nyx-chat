# Pass 8 — Verify fix pass 7 (working tree, not yet committed)

Changed files: `packages/shared/src/ohttp.ts`, `server/src/app.ts`,
`server/src/routes/ktQuery.ts`, `server/src/utils/ohttpToken.ts`,
`server/tests/ohttp.test.ts`, `web/src/lib/{db,keychainDb,ktBundleProof,ktMonitoring}.ts`,
`web/src/store/auth.ts`, `web/src/lib/__tests__/ktMonitoring.test.ts`, `docs/34`.

## N7-01 — contact hash out of URL: **PARTIAL**

Correct:

- New POST route (`ktQuery.ts:110-117`) uses the same `searchInputFromQuery`
(base64url validation 32 bytes, `last`/`distinguished` integer > 0) — there
are no invalidated input lines.
- Allowlist OHTTP adds `POST /api/keys/kt/search` only; GET is still rejected
  (`ohttp.test.ts:160-167`, 18/18 lulus).
- 4 KB body limit enforced gateway and tested (`ohttp.test.ts:188-205`).
- Safe CSRF exception: only when **no** session cookies
  (`app.ts:427-444`), and `embed_at` also count as session cookies.
- OHTTP tokens remain restricted to the allowlist at `requireAuth`
  (`middleware/auth.ts:32-36`), so the leaked token cannot be used to other routes.
- Gateway forwards `content-type` (not on prohibited list), so
  `express.json()` still parses the body.

Which has not been:

- The server still knows **which account** is looking for **what hash** (the OHTTP token carries
  `id`), and default OHTTP **off** (`VITE_OHTTP_ENABLED`). So social graph
  reconstruction by the server is not yet covered — only log/URL/edge. Look
  `20-findings.md` note N7-01.

## N7-02 — PK `ktMonitoring` becomes HMAC: **REGRESSION (N8-01)**

The design is correct (PK = `crypto_generichash(32, searchKey, subkeyMasterSeed)`,
original search key is sealed), lazy legacy migration is also neat (legacy row is read,
moved to PK HMAC, then deleted; vault locked → left as is).
But its **KDF throws `TypeError`**, so no newline will do
is written and the entire verification path becomes `unavailable`. Green test because
`deriveKtSearchIndexKey` is mocked. Details + proof: N8-01.

## N7-03 — document "not yet used for production": **CLOSED**

`ktMonitoring.ts:26-32` now states the loop is installed at `App.tsx`
(delay 30 s, interval 6 hours), and `docs/34` §34.6 adds note N7-02/N7-04.
Corresponding code (`App.tsx:407-437`).

## N7-04 — cross-account KT state: **CLOSED, with side effect N8-03**

`logout` calls `clearKtStates()` (wrapped in `.catch`) and
`clearKtConfigPin()` (the function itself swallowed the error, `ktConfigPin.ts:139-148`),
so there is no risk of logout hanging due to this cleanup. `ktGossip`
deliberately not cleaned; anchor `(treeSize, root)` belongs to the global log, doesn't it
accounts, and per-conversation lines use random `conversationId` — no leaks
cross account. But removing the TOFU pin weakens the continuity of trust
(N8-03).

## Five re-challenged "Verified-OK" claims

1. **OHTTP tokens for allowlist only** — persist. `isOhttpScopeRequestAllowed`
   using method+path pair, `originalUrl` split on `?`, and 18 tests
   `ohttp.test.ts` passes (including rejection of GET search and derived paths).
2. **CSRF only passed without session cookies** — persisted. `hasSessionCookie`
includes `at`, `rt`, `embed_at`; any cookie returns a CSRF path.
Cross-site forms cannot install header `authorization`, so path
   OHTTP without cookies has no ambient authority.
3. **Gateway removes identity header** — survives, and actually becomes the cause
   N8-02: `cf-connecting-ip`/`x-forwarded-for`/`x-real-ip` discarded,
   `content-type` maintained.
4. **State KT fail-closed** — logically persists (`saveKtState` only
   called after verification; "Rows should be unchanged" test still exists),
   but now **no writes work at all** (N8-01), so
   This property cannot be used until the next fix.
5. **Dexie migration is safe** — persist. `searchKey` is a non-indexed field, so
   no need for a new Dexie version; `dexieMigration.test.ts` 17/17 pass and
   `ktMonitoring.test.ts` tests legacy → PK HMAC line.
