# Pass 11 — New finds

Pass 1–10 findings were not repeated; see `10-delta.md`. All the evidence below is from
of the code that is read **and** executed on this pass.

---

## N11-01 (Low, high confidence) — two braid era archive tests failed: red web suite

**Concise.** `saveSpqrState` now defaults to `advanced: false`
(`web/src/lib/spqrState.ts:167-176`), and `rotateSpqrStateForNewSession` only
archive the era `advanced` (`:331-360`). Commit `0c337be9` updates fixture
`spqrState.test.ts` (adding `advanced: true`) but **no** updated
`spqrEraArchive.test.ts`, which writes the era state without markers:

```ts
// web/src/lib/__tests__/spqrEraArchive.test.ts:138-140
await saveSpqrState({ sessionId: SESSION, state: era1.bob, version: 'v2' });
await flushSpqrState(SESSION);
await rotateSpqrStateForNewSession(SESSION);      // not archived: advanced === false
```

**Proof of execution.** `npx vitest run src/lib/__tests__` in HEAD:

```
FAIL src/lib/__tests__/spqrEraArchive.test.ts > … > frame era lama ditolak state aktif, tetapi terbuka dari arsip era
AssertionError: expected [] to have a length of 1 but got +0
 ❯ src/lib/__tests__/spqrEraArchive.test.ts:171:22

FAIL src/lib/__tests__/spqrEraArchive.test.ts > … > arsip dibatasi FIFO: hanya tiga era terakhir, terbaru lebih dulu
AssertionError: expected [] to have a length of 3 but got +0
 ❯ src/lib/__tests__/spqrEraArchive.test.ts:193:22

Test Files  3 failed | 106 passed (109)
     Tests  4 failed | 943 passed (947)
```

(The other two failures were not from this commit: `clientVersion` failed also on
`bfca57c7` — proven by worktree; `x3dhOracleInterop` Go build timeout
cools and passes itself in 11 sec → N11-06.)

**Impact.** CI of red units on HEAD. What's more important: the red test is
**sole end-to-end custodian** era archive feature (N5-01) — when "fixed"
by removing the assertion, there is nothing left to prove the old v2 message is possible
read after X3DH rotation.

**Fixed.** Mark the state that represents the traffic era with
`advanced: true` (that's what `utils/crypto.ts` is written in production), then add
the case that really locks in the new behavior: a new era of **no** messages is not
add archive slots. Don't relax file length assertions.

**Test that catches it.** Both tests themselves after updating; run
`pnpm --filter nyx-web test` (not just five KT/SPQR files like pass 10 —
that's where the regression is hiding).

---

## N11-02 (Low, medium-high confidence) — guard `advanced` is inertial in production, and its default leads to era loss

**Concise.** N10-04 claims that new X3DH sessions can be born repeatedly without
order v2 and therefore shift the archive. But all state writers braid in
production of only two, and both marked progress:

```ts
// web/src/utils/crypto.ts:470 (encrypt) and :574 (decrypt)
await saveSpqrState({ sessionId, state, version: 'v2', advanced: true });
```

`grep -rn "saveSpqrState(" web/src` → those two results only. There is no path
saves "era start state": new v2 state created after `encrypt`/`decrypt`
successful (`crypto.ts:452-459`, `:519-527`). As a result, in production every line
existing during rotation is already `advanced`, so `rotate` **always** archives
— exactly the behavior before N9-03. The churn measured in pass 10 comes from the probe/test
which writes the initial state directly (the probe emulates the fixture, doesn't it
`utils/crypto.ts`).

**Current impact.** Zero: no lost eras, and no wasted slots.
The problem is the default direction. `advanced` default means `false`
**new summoners who forget to tag will silently discard the old era**, that is
bug class N5-01 (cross-rotation pending messages become permanently unreadable)
returned without a sound and without a test that caught it — an era archive test precisely
red on HEAD (N11-01).

**Fix.** Reverse default: `advanced` default `true` (conservative = don't
waste era), and callers who write **not yet advanced** state use the flag
explicit (e.g. `fresh: true`) — the only such caller currently
nothing. Alternative: remove the marker and replace it with a check
"this era has traffic" calculated from data that does exist.

**Test.** The cases "era without traffic does not add slots" and "era with
traffic keeps shifting" in `spqrState.test.ts`, plus one assertion that
`saveSpqrState` without the flag **does** create a wasted era.

---

## N11-03 (Info, high confidence) — `docs/33` documentation claims a red test result

**Concise.** The same commit wrote:

```md
<!-- docs/33-spqr-wasm.md:448-450 -->
Test: two eras with different initial states and no messages → the archive stays at **one**
slot; an advanced era still shifts to `[new, old]` and the marker is carried
into the archive.
```

With marker `advanced`, two **no message** eras result in **zero** slots
(none archived) — and that's what the test failure indicates:
`expected [] to have a length of 1`. The sentence "one slot" is only true if the era
The first is advanced, which is not what the sentence says.

**Impact.** Crypto documents stating looser/tighter behavior
than the code is a drift that has already been reported (N5-02) precisely because
misleading reviewers. Here it also hides that the test is referred to
is red.

**Fixed.** Correction of numbers (0 slot for no traffic era; 1 slot if
previous era advanced) and mention the test with file name + case, not
ringkasan bebas.

---

## N11-04 (Info, high confidence) — relay start warning conflicts with selfhost instructions

**Compact.** Relay prints, every time it starts without `OHTTP_TRUSTED_PROXIES`:

```ts
// server/src/ohttp/relay.ts:94-101
if (trustedProxies.length === 0) {
  console.log(
    '[ohttp-relay] OHTTP_TRUSTED_PROXIES kosong: hanya loopback yang dipercaya sebagai proxy. ' +
      'Setel ke alamat/CIDR nginx bila relay diakses lewat jaringan container.'
  );
}
```

While the same commit specifies that for the profile **selfhost** that value
must be **blank** (`deploy/selfhost/README.md`, `verify-boot.sh` §9 which
marking the non-loopback value as `bad`,
`ops/systemd/nyx-ohttp-relay.env.example` fill in the blank). Become an operator
selfhost receives one log line suggesting changing the exact value
is locked blank by the verifier — and when it complies, the per-client tag is lost for
all users (same effect as N10-02).

**Impact.** Operational confusion; not a security bug. An empty value is
correct configuration for the main profile of this repo.

**Fix.** Print only when target gateway is not loopback, or change message
to "blank = true for selfhost (nginx→relay loopback); fill CIDR only
when nginx is on a container network". Use `console.log` for one line
the information is correct; the content is wrong.

---

## N11-05 (Info, high confidence) — IPv6 CIDR in `OHTTP_TRUSTED_PROXIES` is silently ignored

**Compact.** `proxyMatches` supports only **IPv4** exact addresses and CIDRs;
IPv6 entries with `/` always fail to match because `ipv4ToInt` returns `null`:

```ts
// server/src/ohttp/clientTag.ts:107-119
const peerInt = ipv4ToInt(peer);
const baseInt = ipv4ToInt(normalizeAddress(base ?? ''));
if (peerInt === null || baseInt === null) return false;
```

**Proof of execution (real function, `tsx`):**

```
v4 cidr 172.16/12 -> 203.0.113.9     (header used)
v6 cidr fe80::/10 -> fe80::1         (header IGNORED → socket address)
v6 exact ::1      -> 203.0.113.9     (header used)
untrusted peer    -> 198.51.100.20
```

**Impact.** Deployment that puts nginx in an IPv6 container network and populates
`OHTTP_TRUSTED_PROXIES=fd00::/8` will get nginx addresses for all clients —
one shared bucket, no errors and no warnings. `.env.example` and
`ops/systemd/*.env.example` does write "IPv4 CIDR", so this is a limitation
documented, not hidden bugs; the risk is mis-setting
quietly in a form that appears legitimate.

**Fix.** Support IPv6 CIDR (compare `BigInt` from address
normalized), or reject IPv6 entries with `/` at startup with a warning
explicit so that mis-sets are visible.

**Test.** `ohttpClientAddress(req('fd00::5'), { trustedProxies: ['fd00::/8'] })`
must return header value; currently returns a socket address.

---

## N11-06 (Info, medium confidence) — oracle interop timeout when Go cache is cold

**Concise.** `x3dhOracleInterop.test.ts` calls `go run .` per case
(`runOracle`, `execFileSync`). On a machine without a Go build cache, compile
`tools/dr-oracle` passes Vitest's built-in limit of 60 sec:

```
FAIL src/lib/__tests__/x3dhOracleInterop.test.ts > … > ratchet + AEAD dua arah
Error: Test timed out in 60000ms.
```

Running itself after warm cache: **passed in 10.95 sec**.

**Impact.** `pnpm --filter nyx-web test` red on clone/clean machine — exactly
conditions that make people add `--exclude` or increase the timeout automatically
global. The main CI is not hit because job `dr-oracle` separates this step,
but the regular unit suite appears to fail without a cause code.

**Fix.** Increase that test's specific timeout (e.g. 180 sec) or pre-build
binary oracle (`go build -o`) once in `beforeAll`.

**Test.** Test itself on a machine with empty cache (`go clean -cache`).
