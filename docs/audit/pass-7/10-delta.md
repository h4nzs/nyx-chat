# Pass 7 — Delta report

Basis: `dd1426be`. Pass 1: `AUDIT_REPORT.md`. Pass 2–6: `pass-2/`…`pass-6/`.
New find: `20-findings.md`. Verify KT focus: `30-kt.md`.

## One paragraph summary

Fix pass 6 **verified**: `/logout` now sends `force_logout` + `KICK`
device-scoped via pure planner (and `null` if `deviceId` is unknown —
does not change to global logout), the Burner guest id uses the full UUID, and
comment `isVerified` corrected. Fix pass 5 (`b774116c`) is also verified.
New focus — KT state on the client — **fail-closed is true** (state is only written
after verification; configuration pin rejects replacement key; gossip doesn't
adding data to the server), but two metadata leaks emerge from there:
KT query sends contact `usernameHash` to NYX server at URL GET (N7-01, Medium),
and PK `ktMonitoring` stores the plaintext contact search key so that it is sealed
value does not protect monitored contacts from IndexedDB dumps (N7-02, Medium).
There are no Critical/High findings.

## A. Fixed and verified

| ID | Claim repairs | Proof | Verdict |
|---|---|---|---|
| N6-01 | `/logout` sends a device-scoped kick, `null` if `deviceId` does not exist | `utils/logoutKick.ts` (pure planner), `auth.ts:1461-1505` (`loggedOutDeviceId = stored.deviceId`, both emitters accept `kick.deviceId`), `tests/logoutKick.test.ts` (4 tests: planner + installation) | **Closed.** There is no path that converts a `deviceId` loss into a global kick. |
| N6-02 | Burner guest id = full UUID | `auth.ts:791-798` (`guest_${crypto.randomUUID()}`, `burner_${crypto.randomUUID()}`), `tests/guestIdEntropy.test.ts` rejects old pattern | **Closed.** Fixed prefix → `isEphemeralGuestSubject`/limiter unchanged. |
| N6-03 | `isVerified` is not device proof | comments on `/pow/verify` (`auth.ts:1617-1622`) | **Closed as documentation.** |
| N5-02 | Document `spqrRatchet` states the module is used in production | commit `b774116c` + previously verified diff | **Closed.** |
| N5-03 | SPQR suite fails if WASM is missing | commit `b774116c`, new test `HAS_WASM` | **Closed.** |
| N5-04 | Uni limit comment corrected | commit `b774116c` (`main.rs:803-812`) | **Closed as documentation.** |

## B. Still open

| ID | Status | Notes |
|---|---|---|
| N5-01 | **Open** | Cross-era v2 messages without braid archive — protocol decision. |
| N7-04 | **UNVERIFIED** | State KT is not account scoped; `clearKtStates`/`clearKtConfigPin` no caller. Need to test logout→login another account. |
| F-13 | **Not verified** since pass 1 | `pnpm audit --prod` needs network. |
| CSP `style-src 'unsafe-inline'` | Open, deliberate | Not a script execution vector. |
| Race single-active-device sidecar | **Not verified** | Inherited pass 4. |
| Coverage | Open | Internal WASM KT, detailed `metrics.rs`, Rust/fuzz/E2E execution. |

## C. New regression

There isn't any. The `dd1426be` change only adds a kick to `/logout` (with
planner rejecting `deviceId` is empty) and extends guest id; nothing
other paths are touched.

## D. New findings

| ID | Level | Concise |
|---|---|---|
| N7-01 | **Medium** (High confidence) | `defaultFetchProof` sends contact `hash = Argon2id(username)` as a GET query to `/api/keys/kt/search` via `api()` with a cookie (not OHTTP/PIR). The server/log/proxy can reconstruct the social graph from a series of verifications. |
| N7-02 | **Medium** (High confidence) | PK `ktMonitoring.searchKeyHex` plaintext contains `0x75||Argon2id(username)`; public Argon2id parameters + static salt, so IndexedDB dumps without masterSeed can be matched against username candidates → the set of monitored contacts leaks, invalidating the reason for value sealing. |
| N7-03 | Low | The `ktMonitoring` document states the module has not been called production, even though `App.tsx` is running a monitor loop. |
| N7-04 | UNVERIFIED | `clearKtStates`/`clearKtConfigPin` has no caller; whether a regular logout deletes `NyxUnifiedDB` has not been proven. |

## E. Test & checks this pass

- `npx tsc --noEmit` server **exit 0**; web **exit 0**.
- `npx oxlint server/src web/src`: **0 error**, 230 warning.
- `pnpm --filter nyx-server run test`: **785 tests, 783 passes, 0 fails, 2 skips**
  (up 6 from pass 6 — `logoutKick` + `guestIdEntropy`).
- `vitest run` 6 KT files (`ktMonitoring`, `ktGossip`, `keyTransparencyV2`,
  `ktBundleProofV2`, `ktConfigPin`, `privacyStatus`): **60 tests, 60 passes**.
- Not executed: `cargo test`, E2E, `pnpm audit --prod`, Go KT test, drill, fuzz.

## F. Recommended follow-up sequence

1. **N7-01** — wrap KT query with OHTTP + token scoped (pattern
   `POST /api/pir/query`), or at least move the hash to the body of the POST so it doesn't
   log in URL. This touches the route, not the E2EE wire format.
2. **N7-02** — change PK `searchKeyHex` to HMAC with masterSeed; save search
   the key is only in sealed value. Need to migrate Dexie (new version), no
   crypto format change.
3. **N7-04** — run another account logout→login test; if the line holds, call
   `clearKtStates` + `clearKtConfigPin` in the logout path.
4. **N7-03** — document correction; then F-13 and N5-01 before release.
