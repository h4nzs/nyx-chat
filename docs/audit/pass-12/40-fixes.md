# Pass 12 — Fixes

Two pass 12 finds (`20-findings.md`), both closed here. No findings
reopened passes 1–11.

## N12-01 — CIDR without prefix treated as `/0`: CLOSED

**Which is wrong.** `invalidTrustedProxyReason` uses `Number(bitsRaw)`; `Number('')`
is `0`, so `10.0.0.0/` and `fd00::/` are declared valid and apply as
prefix `/0`. `proxyMatches` returns `true` for prefix `0`, so
that entry means "trust all hops": `CF-Connecting-IP` client post consumed
for any address — cancels N10-02/N10-03 on exact mis-sets
looks legit. The form `10.0.0.0/8/8` also passes (and executes as `/8`)
because `split('/')` only takes the first two parts.



1. New helper `parseProxyEntry` — one place that decides the form of entry.
   `null` for more than one `/`, empty base, and prefix that is not 1–3
   decimal digits. `proxyMatches` **fail-closed**: entry `null` never occurred
   match, no path returns `true` for unreadable prefix.
2. `invalidTrustedProxyReason` reports the form per entry (`empty prefix after the slash`, `prefix /eight is not a number`, `more than one slash`), so the relay prints it when starting instead of considering
   it legitimate.
3. `/0` **explicit** (`0.0.0.0/0`, `::/0`) remains valid: it's a decision
written operators, not asymptomatic mis-sets. What was deleted was
`/0` is born from an empty string.

**Test** (`server/tests/ohttp.test.ts`):

- `addressOf('203.0.113.9', { trustedProxies: ['10.0.0.0/'] })` → socket address
  (not the header); same for `fd00::/` with peer `fd00::5`.
- `addressOf('172.18.0.5', { trustedProxies: ['172.16.0.0/8/8'] })` → socket address.
- `addressOf('172.18.0.5', { trustedProxies: ['0.0.0.0/0'] })` → header (control:
explicit `/0` is still respected).
- `invalidTrustedProxyReason` gives reasons for `10.0.0.0/`, `fd00::/`,
  `10.0.0.0/8/8`, `10.0.0.0/eight`; `0.0.0.0/0` remains `null`.

**Documentation.** `docs/10` §10.18 mentions the forms now rejected and the reasons
`/0`; `docs/34` corrected the "IPv4 CIDR supported" claim to IPv4/IPv6+
fail-closed; `CHANGELOG.md` adds a pass 12 entry.

**Impact.** Docker profiles that forgot to write prefix numbers now get
start warning and that entry doesn't match anything (untrusted hop →
client falls to the socket/nginx address, not the client's preferred tag). Selfhost profile
unchanged: `OHTTP_TRUSTED_PROXIES` empty, default loopback.

## N12-02 — fix `clientVersion` only in working tree: CLOSED

Two files that pass 11 measure as fixed but have not yet been committed
(`web/src/lib/api.ts`, `web/src/lib/__tests__/clientVersion.test.ts`) entered
commit pass 12 as is. In summary: `getCsrfToken` reports body `426`
(`CLIENT_TOO_OLD`/`CLIENT_VERSION_REQUIRED`) to `clientVersionGate` before throws,
so the client is too old to see the update screen despite the request the CSRF
token itself is rejected; test differentiates CSRF responses (200+ tokens) of
mutation response (426) and added case "426 on `GET /api/csrf-token` keep turning
on the screen too-old".

With this commit, `git status` is clean on both measured files and suites
pass 12 (137 files, 1136 tests) is a suite on commits, not on the working tree.

## Executed check

| Check | Results |
|---|---|
| `npx tsc --noEmit` (server) | exit 0 |
| `npx oxlint src/ohttp/clientTag.ts tests/ohttp.test.ts` | 0 error |
| `npx tsx --test tests/ohttp.test.ts` | pass all |
| `vitest run` `clientVersion.test.ts` + `csrfTokenSingleFlight.test.ts` | 20/20 lulus |
| `npx tsc --noEmit` (web) | exit 0 |

No reruns on this pass: full web suite, `cargo test`, Go suite
KT, DR oracle, fuzz, and E2E/drill — none of the files in that area changed
apart from the two web files above, the coverage of which has been tested directly.
