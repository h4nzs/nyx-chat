# Pass 6 — Focus verification: session cycle & account recovery (`routes/auth.ts`)

This file **has never been read in full** on passes 1–5 (all of them only
grep the token pattern). This pass reads 1875 lines and checks every gate
towards the helper he called. Here's an area that **sounds**, as claimed
which can be reused (and I have challenged it myself), then the remaining risks.

## 1. Rotasi refresh & deteksi replay — OK

- Rotation using chain `familyId` + `replacedById`; the old token is marked
  `revokedAt`, not deleted (`auth.ts:905-940`), so that replays can be recognized.
- The replay classification is split into pure helpers (`refreshReplay.ts`) with three
  results: `benign` (**direct** successor in window), `session_ended` (none
  life tip → 401 no alarm), `reuse` (revoke family + `force_logout`
  **device-scoped**, `auth.ts:876-902`).
- The tolerance window is clamped (default 2 minutes, maximum 24 hours), so it doesn't exist
  infinite window from env.
- `benign` only applies if `tip.replacesId === presentedId` — chain is over
  fixed length is considered reuse. This closes the misuse window for tokens
  which has long been abandoned.

## 2. Account recovery — OK (PQ-only, single-use nonce)

- `/recover/challenge` publishes a 32 byte nonce, stored 300 seconds with key
  identifier **ter-pepper** (`auth.ts:952-962`), and returns the nonce for
  any identifier — no oracle of account existence.
- `/recover` rejects difference `timestamp` > 5 minutes, **removes nonce before
  used** (read-then-`del`, one shot), and requires `signatureV2`
  ML-DSA is verified against `signingKeyV2` one of the devices
  (`auth.ts:1006-1050`). v1 signatures are no longer accepted.
- Signed messages bind identifier, timestamp, nonce, password
  new, and **all new keys** — no fields can be swapped without
  tampering with the signature.
- Success = `$transaction` which changes the password, deletes **all** devices
  and authenticator, then create a new device (`auth.ts:1063-1087`), so
  the old key is not left.

## 3. Device linking (QR) — OK

- QR tokens are burned with atomic `getDel` (`auth.ts:1136-1176`), not
  check-then-delete.
- `approve` is only permitted by owners of `pending.userId` (`auth.ts:1249-1251`), and
  if `approvePendingLink` loses the race, the orphan Device row is deleted
  (`auth.ts:1279-1284`).
- `complete` verifies **password first**, then burns state
  (`auth.ts:1338-1360`) — typos don't waste links. `complete`
  intentionally not publishing sessions; client via `/login` (one session line).
- The private key remains client generated & encrypted; the server only stores the bundle
  terenkripsi.

## 4. WebAuthn — OK

- `userVerification: 'required'` in **both** directions (registration and login), and
  `verifyAuthenticationResponse(..., requireUserVerification: true)`
  (`auth.ts:1739-1815`).
- Registration challenges are saved per user and then nulled after success;
  Login challenges are stored in the httpOnly cookie and deleted after verification.
- `Authority.credentialID` **unique** in schema, so login verification
  lookup-by-credential is unambiguous.
- Synchronized passkey (`credentialBackedUp === true`) **does** raise
  `isVerified`; only device-bound + UV (`auth.ts:1676-1684`).

## 5. Proof of Work — OK

- The rate-limit identity is taken from `userId` first, not the client header
(`resolvePowIdentity`, `auth.ts:1492-1502`) — formerly `x-nyx-installation-id`
can be rotated to nail the minimum difficulty.
- Atomic INCR+EXPIRE (Lua) for counter challenge and for throttle verify
  (30/hour, checked **before** Argon2 16 MB).
- Challenges are saved per user for 300 seconds and are deleted only upon verification
  successful; The target prefix is ​​derived from the difficulty stored by the server.

## 6. Revocation & KICK — OK except `/logout` (see N6-01)

`/logout-all` revokes all tokens, clears the active device cache, then
send `force_logout` **and** `TransportOpCode.KICK`
(`auth.ts:1400-1410`). `DELETE /api/sessions/:jti` does the same thing
with scope `deviceId`. `/logout` simply revokes the token — that's N6-01.

## 7. Concise: what I didn't check

- Real WebAuthn ceremonies (hardware authenticator), Turnstile, and attestation
  device: read only as code.
- Does the relay actually use guest `sub` as a routing key
  (N6-02 relies on this; its mechanisms on the auth side are proven).
- `DELETE /api/sessions/:jti` I only read the KICK part, not the whole thing
  its handler (pass 2 sweeps it for authorization).
- Rate limit `/refresh`, `/webauthn/*`: no special limiter on the route; i
  did not rate it as a finding because there was no secret guess on that path,
  but this is not verified against the global middleware in `app.ts`.
