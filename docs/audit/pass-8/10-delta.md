# Pass 8 — Delta report

Base: `dd1426be` + **uncommitted fix pass 7** in working tree.
Pass 1: `AUDIT_REPORT.md`. Pass 2–7: `pass-2/`…`pass-7/`.
New find: `20-findings.md`. Verification fix: `30-verify-fixes.md`.

## One paragraph summary

Fix pass 7 **not everything works**. The design direction is correct — hash contacts
move to body POST + allowlist OHTTP, PK `ktMonitoring` becomes HMAC
masterSeed, logging out clears the KT state — but the KDF implementation
calls libsodium with a C API signature, so **always throws
`TypeError`** and KT state is never saved (N8-01, High: control
anti-equivocation dead; contact verification is always `unavailable`). Green test
because the broken function is mocked. Two other findings emerged from that path
untouched: all OHTTP traffic shares one rate-limit loopback bucket
(N8-02), and logging out now clears the TOFU KT pin so the pin is valid only
one session (N8-03). N7-01 is only **partial**: the server still knows the account → hash.
The F-13 is finally covered (`pnpm audit --prod` clear).

## A. Diperbaiki / diverifikasi

| ID | Klaim | Bukti | Verdict |
|---|---|---|---|
| N7-03 | The KT document states the module has not been used | `ktMonitoring.ts:26-32`, `docs/34` §34.6 | **Closed** |
| N7-04 | State KT + pin cleared on logout | `store/auth.ts:873-878`; `clearKtConfigPin` swallow error (`ktConfigPin.ts:139-148`) | **Closed**, with side effects N8-03 |
| N7-01 | The contact hash is no longer in the URL | `ktQuery.ts:110-117`, `ohttp.ts:396-398`, CSRF-exempt only no cookies (`app.ts:427-444`), `ohttp.test.ts` 18/18 | **PARTIAL** — clean log/URL, server still sees account→hash; OHTTP default off |
| F-13 | Dependency audit | `pnpm audit --prod` → *No known vulnerabilities found* | **Closed** |
| N6-01/N6-02 | Repair pass 6 | Does not change in working tree; not changed this pass | Remains closed (not reverified) |

## B. Still open

| ID | Status | Notes |
|---|---|---|
| N7-02 | **REGRESSION → N8-01** | The HMAC design is correct, but the KDF throws; no KT line can be written |
| N7-01 | **Open (Medium)** | Server still accepts `userId` + hash in body; OHTTP only hides IP |
| N5-01 | Open | Cross-era SPQR v2 messages without braid archives — protocol decision |
| CSP `style-src 'unsafe-inline'` | Open, deliberate | Not a script execution vector |
| Race single-active-device sidecar | Not verified | Legacy pass 4 |
| Coverage | Open | WASM KT internal, detailed `metrics.rs`, E2E, fuzz, Go KT test, drill |

## C. New regression

| ID | From fix | Impact |
|---|---|---|
| N8-01 | N7-02 | `deriveKtSearchIndexKey` always `TypeError` → `saveKtState` reject → verify contact `unavailable`, monitor never saves anchor/rotation |
| N8-03 | N7-04 | TOFU KT pin removed on logout → next login blind re-pin; inter-session key swap not detected |

## D. New findings

| ID | Level | Concise |
|---|---|---|
| N8-01 | **High** (High) | `crypto_kdf_derive_from_key(subkey, …)` false API → `TypeError`; all KT state writes fail; test covers it with mock |
| N8-02 | **Medium** (High mechanism) | Gateway dispatch via loopback and dumps `cf-connecting-ip`, so `generalLimiter` (300/15 min) shares one bucket for all OHTTP users; relay 120/min per client accelerates exhaustion |
| N8-03 | Low (High) | Logout clears the TOFU KT pin; protection goes down to per-session |
| N8-04 | Low (Medium) | OHTTP fallback triggers a second cookie request on valid 4xx (e.g. 404 KT_NOT_FOUND) and when OHTTP is misconfigured, no metrics/banner |

## E. Test & checks this pass

- `npx tsc --noEmit` server **exit 0**; web **exit 0**.
- `npx oxlint server/src web/src`: **0 error**, 230 warning.
- `pnpm --filter @nyx/shared run build`: **exit 0**.
- `pnpm --filter nyx-server run test`: **786 tests, 784 passes, 0 fails, 2 skips**.
- `npx tsx --test tests/ohttp.test.ts`: **18/18 lulus**.
- `vitest run` 6 KT files: **61/61 pass**; ktMonitoring+ktBundleProofV2+dexieMigration: **35/35 pass**.
- `cargo test` sidecar: **6/6 lulus**.
- `pnpm audit --prod`: **bersih**.
- Probe libsodium: **THREW** `TypeError: subkey_len must be an unsigned integer`.
- Not executed: E2E, fuzz, Go KT tests, drill, DR oracle, `cargo test` spqr-wasm, entire vitest web suite.

## F. Recommended follow-up sequence

1. **N8-01** — fix KDF call to JS form (`crypto_kdf_derive_from_key(32, 1, 'nyx-kt01', masterSeed)`), then add test without mock. Without this, all other KT work is meaningless.
2. **N8-02** — do not use IP-based `generalLimiter` for OHTTP lines; key of the identity token or signed internal header.
3. **N8-03** — KT pin scope per account, not delete on logout.
4. **N8-04** — fallback only for transport/5xx failures + degradation metrics.
5. **N7-01** — if the privacy goal is that the server does not know the account→hash, KT search needs an anonymous path (OHTTP + account-unbound token, or PIR), not just POST.
