# Pass 2 — Sapuan otorisasi endpoint (fokus khusus)

Files in pass 1 have not been fully read: `sessions.ts`, `backup.ts`,
`previews.ts`, `callTokens.ts`, `stories.ts`, and the remainder `users.ts`.

## Result: no new verified IDORs

| Endpoint | Gate | Verdict |
|---|---|---|
| `GET /api/sessions` | `requireAuth`; list only `refreshToken` belonging to device belonging to `req.user.id` | OK |
| `DELETE /api/sessions/:jti` | `requireAuth` + `revokeSessionFamily(prisma, {jti, userId})` (utility tested, check ownership before revoke) | OK |
| `POST /api/backup/presign` | `requireAuth` + `isVerified` + clamped TTL size/URL + `deriveBackupObjectKey(secret, userId)` (no userId in key) | OK |
| `POST /api/backup/download-url` | `requireAuth` + key derived from **calleruserId** (no key parameter) | OK |
| `DELETE /api/backup` | idem, just the object itself | OK |
| `POST /api/previews` / `POST /api/previews/image` (was GET, see docs/43 T1) | `requireAuth`; `validateRedirectChain` + `redirect: 'manual'` + 5MB stamp + mandatory `image/*`; URL in body, `Cache-Control: private, no-store` | OK |
| `POST /api/call-tokens` | `requireAuth`; TURN credentials are scoped to user/call | OK |
| `GET /api/stories/user/:userId` | `requireAuth`; blocklist + rate limit atomik per (requester,target) | OK |
| `GET /api/stories/:id` | `requireAuth`; blocklist checked via `authorTag`→`resolveRoutingUser` | OK |
| `DELETE /api/stories/:id` | ownership = `tagCandidates(userId).includes(story.authorTag)` | OK |
| `POST|DELETE /api/users/:id/block` | check `req.user` manual (not middleware, but effective) | OK |

Complimented details (not findings): `UserHiddenConversation` without FK and without
`userId` plaintext, sealed tag based `blockedUser` with `tagCandidates()`
(old+new key candidate), and `verifyObjectKeyToken` (random key + HMAC, docs/43 T2) to delete object R2
(`server/src/routes/messages.ts:369`) menutup F-08.

## New findings (low)

### N-01 (Low) — `GET /api/users/:id` open without authentication — **CORRECTION: already closed**

> **Correction 2026-11-01.** This finding is incorrect: `server/src/routes/users.ts:43`
> installed `router.use(requireAuth)` for **entire** router (way up the route
> `/:id`), so the anonymous caller already gets a 401 before the handler runs.
> Explicit guard `if (!req.user)` is still added as a net when routing
> dipindah. Lihat `40-fixes.md`.


`server/src/routes/users.ts:685` does not use `requireAuth` and does not check
`req.user`; `app.ts:504` installs `usersRouter` without global auth middleware.
The response contains `encryptedProfile`, `isVerified`, `hasCompletedOnboarding`, and
device public key.

- Encrypted profile contents & public keys are public by design, however
  This endpoint also provides **account existence oracle** and onboarding metadata
  to a caller without a session. 128-bit random ids limit practical enumeration, so
  the impact is small — but the claim “the server knows as little as possible” is better
  enforced with `requireAuth` (client is always logged in when opening profile)
  or limit the fields returned to anonymous callers.
- Fix: add `requireAuth` (one word) — no anonymous caller
  verified in `web/src` (`grep` found usage only in the groove
  ber-login).

### N-02 (Low) — typing filter not scoped to `conversationId`

`server/src/network/realtimeHandlers.ts:514-537` filters targets to peers
**global**, not a member of the conversation named in the payload. The attacker
sharing one group with the victim can still send `typing` with `conversationId`
another conversation (the victim ignored it due to local filters, so it's just
noise — not a leak). Improvements in line with REG-2: use
`filterConversationMembers(..., conversationId, ...)`.

### N-03 (Low) — gate F-02 does not check `expiresAt`/`tokenEpoch`

`findMembership` (`server/src/utils/routingIdentity.ts:196-200`) just checks
**existence** row. Rows of members whose tokens have expired but haven't yet
in-GC is still considered a member for writing SYSTEM lines
(`group:fulfilled_key`/`metadata:updated`). Limited impact (old members who
already kicked the row deleted, `groups.ts:527`), but consistent with the gate
else: add `expiresAt: { gt: new Date() }` and match `tokenEpoch` with
`conversation.groupEpoch`.

## Residuals that require product decisions

- **CSP `'unsafe-inline'` in `scriptSrc`** (`server/src/app.ts:100-124`): wildcard
  `*.cloudflare.com` has been discarded (F-10 is done), but `'unsafe-inline'` remains
  demi inline script in `index.html`. As long as it exists, CSP is not an XSS mitigation
  the strong; the correct path is the nonce/hash, not adding the wildcard back.
- **`userHiddenConversation` for conversation generator**: see REG-2. Write
  row for creator will also make per-contact presence work in that group
  he created (now empty), so this fix has positive side effects.
