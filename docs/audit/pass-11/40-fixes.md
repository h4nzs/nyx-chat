# Pass 11 — Perbaikan

Six findings `20-findings.md`. No pass 1–10 re-opened findings,
except for regression N11-01 which was introduced by commit `0c337be9`.

## N11-01 — two braid era archive tests failed: **CLOSED**

**Root of the problem.** `saveSpqrState` defaults to `advanced: false`, and
`rotateSpqrStateForNewSession` only archives the era `advanced`. Fixtures
`spqrEraArchive.test.ts` writes the era state without markers, so it's always archived
blank: `expected [] to have a length of 1` and `… of 3`.

**Fix.** Defaults are reversed (see N11-02), so that fixtures represent the era
re-traffic is archived without relaxing a single assertion. Plus
one case that really locks in the new behavior: the **marked** new era
`advanced: false` does not shift the archive, and the old era frame remains open from
slot 0.

**File.** `web/src/lib/spqrState.ts`, `web/src/lib/__tests__/spqrState.test.ts`,
`web/src/lib/__tests__/spqrEraArchive.test.ts`.

## N11-02 — default `advanced` leads to era loss: **CLOSED**

**Root of the problem.** Condition N10-04 cannot be achieved via the production line (only
two state writers, both `advanced: true`), but the default `false` creates
new callers who forget to mark **quietly** throw out the old era — the bug class
N5-01 without sound and without guard test.

**Fix.** Conservative default: state is considered advanced **except**
the caller writes explicit `advanced: false`. Fixed pending write merge
"sticking" (`advanced: false` cannot undo an already advanced move).
No production writer sets `false`; two lanes in
`utils/crypto.ts` remains `true`.

**Test.** `simpan tanpa penanda dianggap maju: era lama tetap diarsipkan` and
`penanda false eksplisit menang atas default konservatif`.

## N11-03 — `docs/33` claims red test results: **CLOSED**

Figures corrected: two eras without traffic **marked** yield **zero**
slot, not one; the advanced era shifts to `[baru, lama]`. New paragraph too
mention file names and test cases, not free summaries, and explain
default konservatif N11-02.

## N11-04 — start relay warning conflicting with selfhost: **CLOSED**

The relay now calculates whether the target gateway is loopback. Selfhost (gateway
`127.0.0.1`) gets one line of information that empty value is **true**; just
profile with a non-loopback gateway (Docker) that is advised to set the nginx CIDR.

**File.** `server/src/ohttp/relay.ts`.

## N11-05 — IPv6 CIDR silently ignored: **CLOSED**

`proxyMatches` now supports both IPv4 **and** IPv6 exact addresses and CIDRs
(128-bit comparison `BigInt`, with `::ffff:` normalization remaining on the IPv4 path).
Prefixes outside the address family range are never matched. Unable entry
parsed (hostname, prefix `/129` on IPv6, `/33` on IPv4) reported per
entry at relay start and the entry is not trusted — mis-set is visible,
instead of turning into one shared bucket.

**Test.** Three IPv6 assertions in `ohttp.test.ts` (matched CIDR, network different CIDR,
prefix out of range) plus test `invalidTrustedProxyReason`.

**Documentation.** `.env.example`, `ops/systemd/nyx-ohttp-relay.env.example`, and
`docs/10` §10.18 mentions IPv4/IPv6 and the requirement to clear them on selfhost.

## N11-06 — oracle interop timeout when Go cache cold: **CLOSED**

Both tests `x3dhOracleInterop.test.ts` use `INTEROP_TIMEOUT_MS = 180_000`
(previously defaulted to 60 sec). Reasons and warm cache numbers (≈ 11 sec) are noted in
comments; no tests were skipped.

## Pengaman selfhost

- `deploy/selfhost/scripts/verify-boot.sh` §9 keeps marking **all** values
  non-loopback as `bad`; the comments now mention IPv4 and IPv6 CIDRs
  equally invalid for selfhost profiles.
- `sync-selfhost.sh --check` remains the drift gate for the relay unit and
  site config nginx (`CF-Connecting-IP $remote_addr`, `set_real_ip_from 127.0.0.1`).

## Executed check

- `npx tsc --noEmit` server and web — exit 0.
- `oxlint` on seven changed files — 0 errors.
- `npx tsx --test tests/ohttp.test.ts` — pass (includes new IPv6 assertion).
- `npx vitest run src/lib/__tests__/spqrState.test.ts src/lib/__tests__/spqrEraArchive.test.ts`
  — lulus.

Not running: full web suite (took ~530 sec for `src/lib` only), E2E,
`cargo test`, drill DR, `go clean -cache` to reproduce N11-06 from scratch.
