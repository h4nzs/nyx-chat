# Pass 2 — Implemented fixes

Date: 2026-11-01. Base: `73a5d656` + report `20-regressions.md` /
`30-authz-sweep.md`. There are no commits here; all changes are in worktree.

## Ringkasan

Two High regressions (REG-1, REG-2) closed **without client contract changes** —
the source of the evidence is moved to the data the server actually holds per conversation —
and two of Low's findings (N-02, N-03) were also closed. N-01 apparently **is closed**
by `router.use(requireAuth)` at `routes/users.ts` (mistaken pass 2 finding);
Explicit guard is added as a net.

| ID | Action | File |
|---|---|---|
| REG-1 | The recipient of `message:view_once_opened` is verified with participant proof **per conversation** (membership / receipt / session key), not `targetRecipient === userId`. Events are limited to line `isViewOnce` (previously any participant could delete a regular message). `message:viewed` notifications use sealed `senderId` or `targetRecipient`, but only if the person is a participant in the conversation. | `server/src/network/realtimeHandlers.ts`, `server/src/utils/conversationParticipants.ts` |
| REG-2 | `typing` and `session:fulfill_response` use evidence per `conversationId` payload, not the global peer union (`collectPresencePeers`) which is empty in 1:1 and for group creators. | `server/src/network/realtimeHandlers.ts`, new util `conversationParticipants.ts` |
| N-01 | It is closed `router.use(requireAuth)` (line 43). Guard `if (!req.user)` is explicitly added to `GET /:id` as a net when the route is moved. | `server/src/routes/users.ts` |
| N-02 | The typing filter is now scoped to `conversationId` (not global peers). | same as REG-2 |
| N-03 | SYSTEM write gate uses `findMembership(..., { requireFresh: true, groupEpoch })`: epoch must be the same and expiry has not passed grace (`evaluateMemberToken`), consistent with `/api/groups/*`. Reading "line exists" (leave) remains the old mode so that members with stale tokens can still leave. | `server/src/utils/routingIdentity.ts`, `server/src/utils/groupRealtimeAuth.ts` |

## What evidence to use (and why not a client declaration)

`utils/conversationParticipants.ts` received three pieces of evidence, all scoped to
`conversationId`:

1. row `UserHiddenConversation` (sealed userId) — era group member
   token-first and group message recipients carrying the delivery token;
2. `MessageStatus` with `userId = conversationScopedTag(conversationId, user)`
   — server-derived opaque tag, checked via relation `message: { conversationId }`
   (server can check without saving userId);
3. `SessionKey` belongs to the user's device in that conversation
   (`device: { userId }`) — this is what makes 1:1 key recovery work though
   The recipient has never sent a receipt.

Targets that have been identified via the membership line are not subject to the limit; the rest
are checked per candidate with a maximum of `MAX_PARTICIPANT_FALLBACK_CHECKS = 8`.

## Test

New/updated:

- `server/tests/conversationParticipants.test.ts` (new, 8 cases): each source
proof, fail-closed, conversation scoping, dedupe/input validation, fallback limits.
- `server/tests/realtimeAuthorization.test.ts`: payload `Lightbox.tsx` apa
presence (REG-1) → message deleted + `message:viewed` sent; session proof
  key; non view-once messages cannot be deleted; typing 1:1 without lines
  permanent membership until (REG-2); `fulfill_response` 1:1 relayed.
- `server/tests/groupRealtimeAuth.test.ts`: fake now returns
`tokenEpoch`/`expiresAt`/`groupEpoch` like real lines; two N-03 cases
  (expiry past grace, epoch mismatch) rejected.

## Residual — ditutup 2026-11-01

| Residuals | Action | File |
|---|---|---|
| **F-12** crypto path dead variable | `ciphertext` (variable shading `oxlint web/src/lib/messagePipeline.ts` → 0 warnings. | `web/src/lib/messagePipeline.ts` |
| **F-13** advisory dependensi | `pnpm audit --prod` → **No known vulnerabilities found**. | — |
| **View-once in group** | The new table `MessageViewOnceOpen` records opens **per recipient** with `conversationScopedTag(conversationId, userId)` (not userId). For group conversations message lines are **no longer deleted** by the first opener; read path returns `content: null` only for those already open. 1:1 keeps deleting rows. **[Follow-up 11-01-2026]** Residual "all already opened cannot be counted" closed: `MessageViewOnceRecipient` saves the message destination (`recipientTag` = `conversationScopedTag`, only ids that pass the server participant proof, minus the sender) and `message:view_once_opened` deletes the row at the **last** open — instead of waiting for `expiresAt`. 1:1 unchanged; Old messages without a recipient list remain TTL-only. | `server/prisma/schema.prisma`, `server/src/utils/viewOnceRecipients.ts`, `server/src/network/realtimeHandlers.ts`, `server/src/routes/messages.ts`, `server/tests/realtimeAuthorization.test.ts`, `server/tests/viewOnceRecipients.test.ts` |
| **Presence 1:1 / group creator** | Peers are derived from **two** sources: membership row (used) and device `SessionKey` (new). 1:1 conversations and self-created groups have session keys for all participant devices, so the presence lives **without writing new membership rows** (graph dumps don't add up). | `server/src/utils/presencePeers.ts`, `server/tests/presencePeers.test.ts` |
| **CSP `'unsafe-inline'` (F-10)** | `'unsafe-inline'` is dumped from `script-src` in `app.ts` **and** nginx no longer loads it; wildcard `https://*.cloudflare.com` was also removed from `$app_csp`. The prerequisites are tested: `web/index.html` does not have an inline `<script>` (PWA uses an external `registerSW.js`). `style-src` remains `'unsafe-inline'` for block loader. | `server/src/app.ts`, `ops/nginx/nyx.conf`, `docs/03`, `README.md`, `server/tests/cspPolicy.test.ts` |
| **F-11 (client)** | Verified: `storeReceivedSessionKey` **does** not install blind lock. The `SESSION_KEY` path simply accepts the X3DH v2 payload, derives the lock with `deriveSessionKeyAsRecipient`, and (handshake v2) matches `initiatorSigningKeyV2` with the bundle peer (KT). Derivation failure of `return` before `storeSessionKeySecurely`. Plus server strengthening: **fulfiller** `session:fulfill_response` must now also be a conversation participant (previously only the requester). | `web/src/utils/crypto.ts`, `server/src/network/realtimeHandlers.ts` |
| **U-01 csrf not available** | Mutations are no longer sent without a token: one retry, then stops with code `CSRF_UNAVAILABLE` → `api_csrf_unavailable` (4 languages) reads "nothing sent". | `web/src/lib/api.ts`, `web/src/lib/apiErrorText.ts`, 4 locale `errors.json` |

### Residuals that are left (not gate debt)

- **Group view-once, honest limits:** schema does not maintain a list of per recipients
  messages, so the server cannot calculate "all opened". Defensive line
  until `expiresAt`/unsend, and the contents are only emptied for those who have
  open. Full mitigation requires per-message targets in the protocol.
- **F-12 remaining `no-unused-vars` global** (236 warning) not pursued: AGENTS
  prohibits raising the rule to `error` before the number is 0, and this is cosmetic.
