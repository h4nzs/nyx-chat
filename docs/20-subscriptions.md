# 20 — Trust Tiers & Future Paid Features

Anti-spam trust tiers, the rule that the core product stays free, and the constraints any future payment rail must meet — plus the auxiliary reporting/admin surfaces.

## 20.1 Trust tiers (anti-spam without PII)

There is no paid tier. Two states exist, and both are free:

| Tier | How you get it | Limits (`packages/shared/src/constants.ts` `LIMITS`) |
|---|---|---|
| **Sandbox (`isVerified: false`)** | default on registration | 3 new chats or groups/day, no uploads or backups |
| **Verified (`isVerified: true`)** | WebAuthn passkey **or** proof-of-work | 500 group members, 500 MB uploads/backups |

- **Proof-of-Work:** `GET /api/auth/pow/challenge` (Argon2, difficulty escalates via Redis INCR), `POST /api/auth/pow/verify` sets `isVerified`.
- **WebAuthn verification** also registers a passkey (see `14-auth-identity.md`).
- The server enforces `sandbox:newchat:<user>:<date>` (max 3 new chats or groups/day for unverified) via the atomic Lua counter; message sends count against the per-token rate limit for every account.
- Verification is anti-spam, not a paywall: nothing in this table can be bought.

## 20.2 Messaging and groups are free

Message rate limits, group creation, group capacity, E2EE, key transparency, anonymity and uploads are **product fundamentals, not entitlements**. A future paid offering must be additive (a cost-bearing feature such as storage or an extra convenience), never a gate on talking to people.

The NOWPayments rail and the `SUBSCRIBER` tier were removed on 2026-12-15, before launch, with no data to migrate: no route, no webhook, no schema column, no UI. The payment provider is not decided yet, so keeping a dead integration would only add webhook attack surface and a hidden second limit system.

## 20.3 Constraints for a future paid feature

If and when one is added:

- **Anonymous receipts.** Payment must produce an anonymous receipt credential that the account redeems for an entitlement. The server may store the redemption tag and expiry — never the payer identity, transaction id, email, or a link between an account and a payment.
- **No PII at the boundary.** No billing address, no invoice with a username, no fiat rail that leaves a financial paper trail tied to a person.
- **Client-side entitlement check where possible.** The fewer server rows that say "this user paid", the smaller the metadata leak; prefer a short-lived signed token the client holds.
- **Signal is the reference model**, not a competitor to copy blind: `Signal-Server` implements `grpc/SubscriptionsGrpcService`, `grpc/BackupsGrpcService`, `configuration/IssuedReceiptsTableConfiguration` and a zkgroup `ReceiptCredential` redemption path, so a store purchase unlocks a feature without the server learning who paid. Local checkout of that code: `~/signal`.
- **Never gate:** messaging, groups, E2EE/ratchet, key transparency, registration or anonymity, basic uploads.

Decide the provider before writing code; a new `docs/` page should then describe the flow end to end.

## 20.4 Reports & admin

- `POST /api/reports/user` and `POST /api/reports` store report detail **sealed** in `Report`; the Discord webhook receives only the opaque `reportId`, kind, and time (no userId, no device info).
- **Admin console** (`/admin-console`, `AdminDashboard`): `GET /api/admin/system-status`, `banned-users`, `reports`, `ban`/`unban`.

## 20.5 Files to know

| File | Role |
|---|---|
| `web/src/store/verification.ts` | verified status |
| `web/src/pages/AdminDashboard.tsx` | admin console |
| `server/src/routes/auth.ts` | PoW challenge/verify |
| `server/src/routes/admin.ts` | admin endpoints |
| `server/src/routes/reports.ts` | Discord reports |
| `server/src/utils/uploadLimits.ts` | upload size policy |
| `packages/shared/src/constants.ts` | `LIMITS` |
