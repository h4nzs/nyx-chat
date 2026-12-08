# Pass 9 — New discoveries

Pass findings 1–8 were not repeated; see `10-delta.md`. All findings are below birth
from paths **created/modified** by `0a8a2e2b` and `09bc7d04`.

---

## N9-01 (Medium, high confidence) — anonymous KT proof via OHTTP sharing one bucket 240/minute

**Concise.** KT proof routes are now anonymous:

```ts
// server/src/routes/ktQuery.ts:120
router.post('/search', ktProofLimiter, async (req, res) => {
```

`ktProofLimiter` uses the same tag generator as the other limiters
(`server/src/middleware/rateLimiter.ts:24`, `:173-175`, `max: 240` per minute),
that is:

```ts
// server/src/utils/clientIp.ts:75-76
export function clientRateLimitTag(req) {
  return ohttpTokenSubjectTag(req) ?? clientIpTag(req);
}
```

The N8-02 fix relies on **subject token OHTTP** (`clientIp.ts:63-71`) to
grants one bucket per account. But the client now deliberately **doesn't send
token** on this path:

```ts
// web/src/lib/ktBundleProof.ts:396
withToken: false,
```

So `ohttpTokenSubjectTag` is always `undefined` → `clientIpTag` → `req.ip` =
`127.0.0.1` (gateway calls API via loopback and **discards**
`cf-connecting-ip`/`x-forwarded-for`, `packages/shared/src/ohttp.ts:430-449`).
Result: **one** tag, **one** counter, for all OHTTP users.

**The arithmetic that makes this up is not just theory.** The relay limits 120
requests/minute per client (`server/src/ohttp/relayApp.ts:95`), while bucket
API 240/minute. Two clients verifying multiple contacts (one POST per contact,
plus 6 hour monitor) is enough to use up that bucket; one attacker without
Accounts can also get close to 120/minute and block other users after ±2 minutes.

**Impact.** All OHTTP users receive `429 KT_PROOF_RATE_LIMITED`. Because
`checkBundleAgainstKeyTransparency` maps the failure to `unavailable` and
installed backoff, contact verification and KT monitor stopped for everyone —
Newly improved anti-equivocation control N8-01. Attackers don't need to
account: the route is anonymous, and the searched hash does not need to be valid to spend
bucket (400 still counts).

**Already documented, but less sharp.** `docs/34` §34.7 mentions
"Anonymous requests via OHTTP all arrive from `127.0.0.1`, so it's a limiter
`ktProofLimiter` … share one bucket" — honest, but didn't mention that
**two reasonable clients** would have been enough to use up that allotment, and nothing
metrics/alerts for the condition. That's why this finding remains on record
(limits are known, the consequences are greater than written).

**Recommended fix.** Do not anonymous key limiter with IP loopback:
(a) relay signing client tag (`HMAC(pepper, alamat klien)` in header
internal) and the API uses that tag — the raw IP still doesn't go into Redis; or
(b) OHTTP lane-only separate bucket with much larger aggregate limits
plus metric circuit-breaker; or (c) an anonymous token with scope `kt-proof` which
doesn't carry `sub` but has `jti`, so one client per bucket without
link to an account.

**Test that catches it.** Integration test: two requests without `Authorization`
via loopback dispatcher with the same `req.ip` should get **different bucket**
when the client tag is signed relay; now both share one counter.

---

## N9-02 (Low, medium confidence) — KT pins "none" and "unknown account" are not differentiated

**Concise.** Pins are read and written only when `useAuthStore.getState().user?.id`
there are:

```ts
// web/src/lib/ktConfigPin.ts:151-152
const accountId = await currentKtAccountId();
if (!accountId) return undefined;
...
// web/src/lib/ktConfigPin.ts:166-167
const accountId = await currentKtAccountId();
if (!accountId) return;
```

`resolveConfig` treats `undefined` as **never pinned**, so
`pinChanged = true` and the server presented configuration are accepted
(`web/src/lib/ktBundleProof.ts:546`), then `commitKtConfigPin` calls
`saveKtConfigPin` which — under the same conditions — **doesn't write anything**.

**When occurs.** If `user` is empty while the vault is open: verify that
is running at logout, or a store that has not been hydrated at boot. In
that window TOFU protection is off for the session: the `signatureKey`
exchanged servers are accepted without comparison.

**Why isn't it worse.** The old pin row **isn't** overwritten (writing either
no-op), so the next session with `user` filled will compare again and
reports `unverifiable`. The disadvantage is one verification session without an anchor.

**Fix.** Distinguish three states: `no-account` (do not verify/commit
at all — treat them as `unavailable`), `no-pin` (TOFU), and
`pin`. Minimal alternative: if `user` is empty but `ktConfig` contains rows,
return `unavailable`, not `undefined`.

---

## N9-03 (Low, medium confidence in mechanism) — every rotation shifts the archive, including rotations without v2 traffic

**Concise.** `rotateSpqrStateForNewSession` always shifts the three-slot FIFO
(`web/src/lib/spqrState.ts:304-330`), and is called at **two** birth points new
session: sender (`web/src/utils/crypto.ts:2218-2226`) and receiver
(`web/src/lib/messagePipeline.ts:426-433`). If newborn X3DH sessions are repeated
times without a v2 message in between (retry handshake, both sides establish a session
adjacent, conversations that frequently open new sessions), archives filled with state
almost identical and **actually an old era wasted** before three slots used.

**Impact.** N5-01 protection may wear off more quickly than that
advertised ("last three eras") to peers who frequently re-handshake. No
losing security, but losing pending messages — the same class of bug
with the N5-01, only in narrower conditions.

**Coverage notes.** How often new sessions are born in the field **no
measured**; the mechanism is read from the code.

**Fix.** Don't shift archives if the active state has never been advanced
(hash state is the same as file slot 0), or move the rotation to that point
actually establish a new session (after successful X3DH, not every time the path
it is re-executed).
