# Pass 9 — Delta report

Base: `09bc7d04` + one uncommitted test change.
Pass 1: `AUDIT_REPORT.md`. Pass 2–8: `pass-2/`…`pass-8/`.
New find: `20-findings.md`. Verification fix: `30-verify-fixes.md`.

## One paragraph summary

Both commit fixes work. N8-01 **completely lost**: KDF call already
is JS, and the probe with native libsodium returns 32 bytes
different deterministic per seed — no longer `TypeError`. Braid era archives
v2 (N5-01) was even more powerful than I expected: 40 pending messages, incl
reverse order, opens from unadvanced archive state. Anonymous KT routes
(N7-01) closes the account→hash association without adding a new enumeration oracle.
Two things remain: the N8-02 fix does not reach the most precise path
frequently used — anonymous KT proof via OHTTP without a token sharing **one** bucket
240/minute for all users (N9-01, Medium), and pins per treat account
"unknown account" is the same as "not yet pinned" (N9-02, Low). Rotational churn
archive (N9-03, Low) is a narrow remnant of N5-01.

## A. Diperbaiki / diverifikasi

| ID | Bukti | Verdict |
|---|---|---|
| N8-01 | KDF probe: 32 bytes, deterministic, differs per seed; `ktSearchIndexKey.test.ts` 5/5 | **Closed** |
| N8-02 | `clientRateLimitTag` + `rateLimitIdentity.test.ts` 36/36 for tokenized traffic | **Partially closed** → N9-01 |
| N8-03 | `ktConfigPinRowId`, logout without deleting pin, `ktConfigPinScope.test.ts` 5/5 | **Closed** → N9-02 |
| N8-04 | 4xx fail-closed, fallback only transport/5xx (`ktBundleProof.ts:400-427`) | **Closed** |
| N5-01 | `spqrState.ts:304-330`; WASM probe 40 messages + reverse order | **Closed** → N9-03 |
| N7-01 | `ktQuery.ts:120` anonymous; `credentials:'omit'`; `withToken:false`; allowlist 4 KB | **Closed** |
| N7-02 | Closed by N8-01 | **Closed** |
| F-13 | `pnpm audit --prod` net (pass 8, unchanged) | Remain closed |

## B. Still open

| ID | Status | Notes |
|---|---|---|
| N9-01 | **New (Medium)** | Anonymous KT lines via OHTTP bucket sharing 240/minute; two clients simply spend it |
| N9-02 | **New (Low)** | `user` empty = "not pinned yet" → one verification session without anchor |
| N9-03 | **New (Low)** | Iterative rotation shifts archives and discards truly old eras |
| N8-02 remaining | Open (documented) | Only for traffic without tokens; see N9-01 |
| CSP `style-src 'unsafe-inline'` | Open, deliberate | Not a script execution vector |
| Race single-active-device sidecar | Not verified | Legacy pass 4 |
| Coverage | Open | E2E, fuzz, Go KT test, drill, DR oracle, `cargo test` |

## C. New regression

There were no functional regressions in the tested pathways. Two design side effects
recorded as N9-01 and N9-02; both come from the fix, not from the old code.

## D. New findings

| ID | Level | Concise |
|---|---|---|
| N9-01 | **Medium** (High) | anonymous `POST /api/keys/kt/search` + `withToken:false` → tag `127.0.0.1`; `ktProofLimiter` 240/min shared with all OHTTP users; relay 120/min per client → two clients consuming bucket, KT `unavailable` for all |
| N9-02 | Low (Medium) | `loadKtConfigPin` returns `undefined` when `user` is empty, and `saveKtConfigPin` no-op under the same condition → `resolveConfig` receives config as TOFU; the old pin is not overwritten so the next session detects |
| N9-03 | Low (Medium) | `rotateSpqrStateForNewSession` shifts FIFO every time it is called, including rotation without v2 traffic → real time can be wasted before three slots are used |

## E. Test & checks this pass

- `npx tsc --noEmit` server **exit 0**; web **exit 0**.
- `npx oxlint server/src web/src`: **0 error**, 229 warning.
- `tsx --test` ktQuery + ohttp + rateLimitIdentity: **36/36**.
- `vitest run` 5 files (ktSearchIndexKey, ktConfigPinScope, spqrEraArchive,
  spqrState, ktMonitoring): **39/39**.
- `vitest run` 10 file KT/Dexie/spqrMessagePath: **100/100**.
- KDF probe: correct shape OK; seed 64/16/31 bytes **THREW** `invalid key length`.
- Era archive probe (original WASM): 40 messages + reverse order **all matches**.
- Not executed: E2E, fuzz, 58 Go KT tests, drill, DR oracle, `cargo test`,
  the entire vitest web suite.

## F. Recommended follow-up sequence

1. **N9-01** — give anonymous KT lines a per-client identity that cannot be spoofed:
   relay signing client tags, or separate aggregate OHTTP buckets + alerts.
   Without this, anti-equivocation fixes can be turned off without an account.
2. **N9-02** — differentiate `no-account` from `no-pin`; when the account is unknown,
   return `unavailable` instead of TOFU.
3. **N9-03** — skip rotation if the active state has not advanced; rotation only at the point
   X3DH sukses.
4. Add metric `kt_ohttp_degraded_total{reason}` for privacy degradation
   visible on the dashboard, not just `console.warn`.
