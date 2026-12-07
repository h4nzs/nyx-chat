# Pass 12 — New discoveries

Pass findings 1–11 were not repeated; see `10-delta.md`. The evidence below comes from
code is read **and** executed on this pass.

---

## N12-01 (Low, high confidence) — validator `OHTTP_TRUSTED_PROXIES` receives CIDR without prefix as `/0`

**Concise.** Validator added for N11-05 uses
`Number(bitsRaw)`; `Number('')` is `0`, so the entry ends in the line
italics **without numbers** is considered a valid prefix `/0`:

```ts
// server/src/ohttp/clientTag.ts:182-196
const [baseRaw, bitsRaw] = entry.split('/');
...
if (bitsRaw === undefined) return null;      // alamat persis
const bits = Number(bitsRaw);                // '' → 0
if (!Number.isInteger(bits) || bits < 0 || bits > max) { ... }
return null;                                  // '10.0.0.0/' is declared VALID
```

`proxyMatches` treats prefix `0` as "matches all":

```ts
// server/src/ohttp/clientTag.ts:157,173
const bits = Number(bitsRaw);
...
if (bits === 0) return true;
```

**Bukti eksekusi** (fungsi asli, `tsx`):

```
entry=10.0.0.0/       reason=null        ← dinyatakan valid
entry=fd00::/         reason=null        ← dinyatakan valid
trailing slash v4 (10.0.0.0/) -> 203.0.113.9   ← header klien DIPERCAYA
trailing slash v6 (fd00::/)   -> fd00::5       ← header klien DIPERCAYA
```

**Why it's dangerous.** `OHTTP_TRUSTED_PROXIES` is the only differentiator between
"this hop is nginx" and "this hop is client". With effective list `/0`, Any
`socket.remoteAddress` is considered a trusted proxy, so `CF-Connecting-IP` client
shipment is used as is. Clients that reach the relay directly (bind Docker
`0.0.0.0`, or open relay port) then can select the tag new in each request —
exactly the hole that is closed N10-03 and the reason N10-02 uses bucket per tag.
For selfhost the value must be empty, however the Docker profile that wrote
`172.16.0.0/` (forgot prefix number) didn't get it any warnings; the validator is
supposed to catch mis-sets instead passed it.

**Scope note.** This `/0` behavior existed before the commit (not a regression
new); what is new is N11-05's claim that “unparsable entries
reported per entry". The form `x/` cannot be parsed but passes, so N11-05
**partially closed**. Test `server/tests/ohttp.test.ts:735-742` does not test
this form (only `/129`, `/33`, and hostname).

**Fix.** Reject `bitsRaw === ''` (and more than one `/`) in
`invalidTrustedProxyReason`, and treat empty prefixes as no entries
valid in `proxyMatches` — never return `true` for that prefix
cannot be parsed. Safer alternative: `proxyMatches` returns
`false` if `bitsRaw` is empty/not a number, so mis-setting is never
memperluas kepercayaan.

**Test caught it.**
`invalidTrustedProxyReason('10.0.0.0/')` should return reason;
`ohttpClientAddress(req('203.0.113.9'), { trustedProxies: ['10.0.0.0/'] })`
should return the socket address, not the header.

**Observed also (Info, merged).** Double slash entries
(`10.0.0.0/8/8`) is received and executed as `/8` because `split('/')` is only
took the first two parts — another form of unreported defect.

---

## N12-02 (Info, high confidence) — fix `clientVersion` only in working tree; HEAD is still red

**Concise.** Two uncommitted files fix a pre-existing failure
reported pass 11:

- `web/src/lib/api.ts:158-171` — `getCsrfToken` reports body 426 to
  `reportClientVersionRejection` before throwing;
- `web/src/lib/__tests__/clientVersion.test.ts` — mock `json()` in response
  error + two tests that differentiate CSRF paths.

**Bukti eksekusi.**

- With working tree changes: `vitest run` **entire suite 1136/1136 pass**
  (137 files), including `clientVersion.test.ts` 15/15.
- Without that change (HEAD `666f37c5`, code `getCsrfToken` still
  `if (!res.ok) throw …`), 426 on `GET /api/csrf-token` never
  hits store, `api()` stops as `CSRF_UNAVAILABLE` status 0, and
  test "CLIENT_VERSION_REQUIRED differentiated from too-old" failed — result
  measured pass 11 at HEAD.

**Impact.** CI running on commits, not on maintainer machines, remains red on one test; user
behavior (too old clients never see the "update NYX" screen) is also still present in the
commit. The repair itself is correct and no I found a regression: `res.json()` is only
consumed in the error path, `reportClientVersionRejection` is idempotent (store maintains
level strictest), and the non-JSON body is swallowed by `try/catch` in the same place.

**Fixed.** Commit both files as is. There are no other changes
needed.
