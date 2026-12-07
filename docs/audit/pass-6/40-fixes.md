# Pass 6 — Perbaikan

Base: `537c432b` + working tree. Finding: `20-findings.md`. Delta: `10-delta.md`.

This pass only found two Low defects (`N6-01`, `N6-02`) and one Info
(`N6-03`). There are no Critical/High findings, so scope for improvement is small
and everything has been implemented + tested in this tree.

## N6-01 (Low) — `/logout` revokes the token without disconnecting the socket

**Fix.** `POST /api/auth/logout` now sends `force_logout` + `KICK`
like `DELETE /api/sessions/:jti`, but **device-scoped**:

- `server/src/utils/logoutKick.ts` (new) — pure `planDeviceLogoutKick()`.
  Returns `null` if `userId`/`deviceId` is unknown. This is intentional:
  `force_logout`/`KICK` without `deviceId` means "logout all devices",
  even though `/logout` is only for one session. Without planner, `deviceId` is
  `undefined` will change silently to global logout.
- `server/src/routes/auth.ts` — `deviceId` is taken from the token refresh row
  verified (`stored.deviceId`), then used as the device to argument
  `emitEventToUser` **and** `sendJsonToUser(..., KICK, ..., false, deviceId)`.
  If the token does not exist in the DB (fallback revoke single JTI), `deviceId` remains
  `null` → no kick at all, not a global kick.
- `server/tests/logoutKick.test.ts` (new, 4 tests) — planner behavior
  (`deviceId` blank/`null`/space → `null`) **and** installation in handler
(regex over block `POST /logout`: both emitters receive `kick.deviceId`).
The second layer is important because a true planner that is not used does not close
  apa pun.

Remaining acceptable differences: `/logout` does not blacklist the entire JTI family
in Redis (only `revokeFamily` marks DB), different from `logout-all`.
It was not part of this finding and was not changed — the refresh token was revoked in the DB
already rejected during rotation.

## N6-02 (Low) — id guest Burner 32 bit

**Fixed.** `guestId` and `guestDeviceId` use `crypto.randomUUID()`
full (formerly `substring(0, 8)`): `server/src/routes/auth.ts` at point
making guests. Prefix `guest_`/`burner_` remains, so all checks
`isEphemeralGuestSubject` and `sub`/`device_id` usage have not changed.
`burnerLimiter` still limits creation per IP, so there are no additional costs.

**Regression guard.** `server/tests/guestIdEntropy.test.ts` (new, 2 tests):
rejects pattern `randomUUID().substring(0, 8)` in `routes/auth.ts` and obliges
full UUID form for both ids.

**Unclaimed.** Impacts relay routing (`sub` guest as channel) only
proven from code, not via E2E; what is closed here is the source
(id entropy), which remains true regardless of the routing path.

## N6-03 (Info) — `isVerified` is not device proof

No change in behavior (that's the trust tier design). Added comments
in `POST /api/pow/verify` (`routes/auth.ts`) which states `isVerified` only
PoW tier and should not be read as "verified device"; if necessary
differentiated, add a separate column.

## Which remains open after this pass

| Item | Status |
|---|---|
| `N5-01` (cross-era v2 order without braid archive) | **Open** — protocol decision, see `docs/33` §33.8 and `pass-5/40-fixes.md`. |
| `F-13` (`pnpm audit --prod`) | Not yet running (needs network). |
| Race single-active-device in sidecar | Inherited pass 4, not yet verified. |
| Coverage | WASM KT, `metrics.rs` detail, E2E/Rust/fuzz/drill not executed this pass. |

## Checks

| Check | Results |
|---|---|
| `npx tsc --noEmit` (server) | **exit 0** |
| `npx oxlint` 4 untouched files | **0 errors**, 2 old warnings (`no-unused-vars` in `auth.ts`) |
| `tsx --test tests/logoutKick.test.ts tests/guestIdEntropy.test.ts` | **6 tests, 6 passes** |
| Full `pnpm --filter nyx-server run test` | **785 tests, 783 passes, 0 fails, 2 skips** |
| `cargo test` (sidecar) | not repeated — this pass does not touch Rust; pass 5 has 0 failures after `main.rs` corrected |

Not executed: E2E, `pnpm audit --prod`, Go KT test, fuzz, drill, DR oracle.
