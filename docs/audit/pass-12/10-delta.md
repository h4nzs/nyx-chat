# Pass 12 — Delta report

Base: `666f37c5` + two uncommitted working tree files
(`web/src/lib/api.ts`, `web/src/lib/__tests__/clientVersion.test.ts`).
Pass 1: `AUDIT_REPORT.md`. Pass 2–11: `pass-2/`…`pass-11/`.
New find: `20-findings.md`. Verification fix: `30-verify-fixes.md`.

## One paragraph summary

The five pass 11 findings fixed in this commit are **completely closed**, and
for the first time all gates are always recorded as "not executed" on
passes 1–11 run on one pass: full web suite (137 files, **1136/1136
pass** with working tree changes), `cargo test` sidecar, Go suite KT, DR
oracle `-check`, and fuzz parser 50 000 iterations — all green. Fix N11-02
(default conservative `advanced`) and N11-01 (two era archive tests) close each other
without relaxing the assertion; N11-04 (message relay) now differentiates selfhost from
Docker; N11-06 (timeout 180 sec) proved sufficient as the interop test passed in
in full suite. One fix **partially closed**: validator `OHTTP_TRUSTED_PROXIES`
the new one (N11-05) allows entries ending in slashes without numbers
(`10.0.0.0/`, `fd00::/`) as prefix `/0`, and `/0` means "believe all
hop” — so mis-settings that should be captured actually expand the surface
`CF-Connecting-IP`. Lastly, fixes `clientVersion` which makes the suite green
still **uncommitted**; on HEAD `666f37c5` one test it stays red and
client-too-old users still don't see the update screen.

## A. Fixed / verified

| ID | Bukti | Verdict |
|---|---|---|
| N11-01 (2 red era archive tests) | `spqrEraArchive.test.ts` **3/3 pass**; traffic-era fixtures use conservative defaults, and the new case `advanced: false` locks the "don't shift files" behavior without relaxing the assertion | **Closed** |
| N11-02 (default `advanced`) | `spqrState.ts:202` → `advanced: input.advanced !== false \|\| existing?.advanced === true`; two new tests ("save without marker is considered forward", "explicit false marker") passed in `spqrState.test.ts` 19/19 | **Closed** |
| N11-03 (docs/33 wrong number) | `docs/33-spqr-wasm.md:449-467` now calls **zero** slots for the `advanced: false` era, one slot only if the old era is advanced, and names file + test case | **Closed** |
| N11-04 (misleading relay message) | `server/src/ohttp/relay.ts:44-52,120-129` compute `gatewayOnLoopback`: selfhost got "blank = true" line, only non-loopback gateways are recommended to fill CIDR | **Closed** |
| N11-05 (IPv6 CIDR ignored) | `clientTag.ts:160-175` compares 128-bit `BigInt`; probe: `fd00::/8` matches `fd00::5`, `fd00::/129` reported; 24/24 OHTTP tests passed | **Partially closed** → **N12-01** |
| N11-06 (oracle timeout) | `x3dhOracleInterop.test.ts:56` → `INTEROP_TIMEOUT_MS = 180_000` (two tests); pass in full suite | **Closed** |
| N9-01…N10-05 | No changes other than above; all related tests passed | Remain closed |

## B. Still open

> Updated 11-05-2026: both of these "new" pass findings have been closed in commit
> `a274175e` (`40-fixes.md`), and the F-13 is now actually running. Repeat proof
> N12-01 on HEAD: `npx tsx --test tests/ohttp.test.ts tests/ohttpRelay.test.ts`
> → **31/31 pass**; defect entries `10.0.0.0/`, `fd00::/`, and `10.0.0.0/8/8`
> no longer matches any hops.

| ID | Status | Notes |
|---|---|---|
| N12-01 | **Closed** (`40-fixes.md`) | Previously: `OHTTP_TRUSTED_PROXIES=10.0.0.0/` or `fd00::/` was accepted and acted as `/0` → all trusted hops, `CF-Connecting-IP` could be fabricated (native function probe). Now `parseProxyEntry` rejects empty/double prefixes and `proxyMatches` fail-closed; `/0` only applies when the write operator is explicit |
| N12-02 | **Closed** (`40-fixes.md`) | Previously: fix `clientVersion` only in working tree; HEAD is red on one test. Now both files enter commit `a274175e` |
| F-13 | **Verified 11-05-2026** | `pnpm audit --prod` → `No known vulnerabilities found`, exit 0. GitHub keeps reporting 11 advisories on the default branch because it counts **devDependency** too (2 high, 5 moderate, 4 low) — that's Dependabot PR territory (`docs/25` §25.5b) |
| CSP `style-src 'unsafe-inline'` | Open, deliberate | Not a script execution vector |
| E2E / drill / load | Open | E2E, drill DR & KT, drill alert, relay load test not executed this pass |

## C. New regression

There isn't any. All files modified by commit `666f37c5` are checked for effects
samping:

1. **Archive braid** — conservative default does not change production behavior (two
   writer `utils/crypto.ts` remains `advanced: true`), and merge write is pending
   cannot lower advanced markers.
2. **Relay** — message branching only changes the log text; `trustedProxies`
   still forwarded to the app in the same form.
3. **Validator** — invalid entries remain untrusted; the only thing that changes
   reporting. One form of escape defect (N12-01), not regression.

## D. New findings

| ID | Level | Concise |
|---|---|---|
| N12-01 | Low (High) | CIDR without prefix (`10.0.0.0/`) is considered `/0` → trust all hops, no warning |
| N12-02 | Info (High) | Repair `clientVersion` uncommitted; HEAD still fails one test |

## E. Test & checks this pass

- `npx tsc --noEmit` server **0**, web **0**; `oxlint` 4 files **0 errors**.
- `npx tsx --test tests/ohttp.test.ts` **24/24**.
- `vitest run` 4 beam focus **49/49**.
- `vitest run` **full**: 137 files, **1136/1136 passes**, exit 0.
- `cargo test` sidecar lulus; `server/kt-query/build.sh test` exit 0
  (`go vet` + `go test ./...`, 4 packages `ok`, 0 `FAIL`).
- `tools/dr-oracle -check` → "oracle vector identical to regeneration result".
- `fuzz:parsers` 50 000 iterations → 0 findings, deterministic.
- Probe `ohttpClientAddress`/`invalidTrustedProxyReason` → N12-01.

## F. Recommended follow-up sequence

> Items 1–2 have been worked on (commit `a274175e`); items 3–4 remain open.

1. **N12-01** — reject empty prefixes and double slashes in validators; make
   `proxyMatches` fail-closed for unparsable prefix; plus two
   assertions (reason + socket address).
2. **N12-02** — commit `web/src/lib/api.ts` + the tests; no code changes
   necessary additions.
3. Run E2E `--project=chrome` (requires sidecar + coturn) at least once
before release, because that's the only big area that hasn't been
   executed in this audit series.
4. Consider running three drills (`client-restore`, `kt-v2-restore`,
   `drill-alerts`) in scheduled CI, not just manual.
