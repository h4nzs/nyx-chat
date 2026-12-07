# Pass 2 — Delta report

Base: `73a5d656` (commit fix for pass 1 findings).
Pass report 1: `docs/audit/AUDIT_REPORT.md`. Regression details: `20-regressions.md`.
Authorization sweep (focus of this pass): `30-authz-sweep.md`. Method/limit: `00-scope.md`.

## One paragraph summary

Seven of thirteen pass 1 findings were covered with proof codes and tests (F-03,
F-04, F-06, F-07, F-08, F-09, F-10), two partially closed (F-02 with residual,
cosmetic F-12), and one **failed in practice** even though the gate was correct (F-01 →
REG-1) — as well as F-05/F-11, whose gate is correct but uses source evidence
which is not present in the real data (REG-2). There are no Critical findings. Two regressions
rated **High** for turning off the privacy and key recovery features completely
silent. The three new findings are all **Low**, from areas in pass 1 that have not been read.

## A. Fixed and verified

| ID | Perbaikan | Bukti | Verdict |
|---|---|---|---|
| F-02 | `authorizeGroupSystemWrite`: member (membership row) **or** admin capability; filtered target `filterConversationMembers` + cap 200 | `server/src/utils/groupRealtimeAuth.ts:82-127`, `server/src/network/realtimeHandlers.ts:651-760` | **Closed**; residual N-03 |
| F-03 | `POST /api/messages` receives `deleteSecret` (32-128 char) and stores its hash | `server/src/routes/messages.ts:185,261`; DELETE keeps verifying `credentialTokenMatches` (`:349`) | **Closed** |
| F-04 | Single-active-device fail-closed when read failed, error result **not** cached | `server/src/network/redisBridge.ts:173-197`; `server/tests/activeDeviceFailClosed.test.ts` | **Closed** |
| F-06 | `urlTtl` and presign retention clamped; burner ignores client `urlTtl` | `server/src/utils/uploadLimits.ts`, `server/src/routes/uploads.ts:88,96,152` | **Closed** |
| F-07 | Pagination using clamped cursor `seq` + `limit` | `server/src/routes/messages.ts:56-66` | **Closed** |
| F-08 | Delete object R2 validates key is intact (`isOwnedObjectKey`); since docs/43 T2 replaced random key + HMAC token (`verifyObjectKeyToken`) | `server/src/routes/messages.ts:364-382`, `server/src/utils/uploadLimits.ts` | **Closed** |
| F-09 | Stamp on `targetRecipients` (500 zod / `MAX_TYPING_TARGETS`), batch receipt, target metadata | `server/src/routes/messages.ts:191-194`, `server/src/network/realtimeHandlers.ts:1255`, `groupRealtimeAuth.ts:37` | **Closed** |
| F-10 | Wildcard `https://*.cloudflare.com` removed from `scriptSrc` | `server/src/app.ts:100-124` | **Closed**; `'unsafe-inline'` remains (residual recorded) |

Note F-02: this fix **does** not break group-first key distribution —
The group creator does not yet have a membership line or admin capability branch
close the case properly.

## B. Still open

| ID | Status | Notes |
|---|---|---|
| F-12 | **Not reverified** | Info/cosmetics (dead variable in X3DH line). `oxlint` still reporting 236 warnings `no-unused-vars`; no downgrades can be attributed to this commit. |
| F-13 | **Not verified** (requires network) | 3 advisory dependencies in pass 1; `pnpm-lock.yaml` changed (marketing/server version bumped). Run `pnpm audit --prod` before release. |

## C. REGRESSION — gate is correct, contract/data is not

| ID | Findings | Level | Evidence |
|---|---|---|---|
| REG-1 | `message:view_once_opened` never passes the gate: client sends `targetRecipient: message.senderId` (interlocutor id) without `deleteSecret`, server requires `targetRecipient === userId` + receipt line. The view-once message is not deleted on the server, `message:viewed` is not sent, while the UI has marked "already seen". | **High** | `web/src/components/Lightbox.tsx:38` vs `server/src/network/realtimeHandlers.ts:889-920` |
| REG-2 | The target typing & `session:fulfill_response` filter uses `collectPresencePeers` which comes from the `UserHiddenConversation` line. That line was **never created for conversation generator** and **doesn't exist at all for 1:1** (`startConversation` doesn't send tokens). Result: typing in 1:1 is off, group creator typing is off, and 1:1 session key recovery is always rejected (silence, only `console.warn`). | **High** | `server/src/utils/presencePeers.ts:77-101`, `server/src/routes/conversations.ts:238-244`, `server/src/network/realtimeHandlers.ts:530-537,608-615`, `web/src/store/conversation.ts:578-584` |

Details, impact and minimum fix: `20-regressions.md`.

## D. New findings

| ID | Level | Findings |
|---|---|---|
| N-01 | Low | `GET /api/users/:id` without auth (`users.ts:685`, installed without auth on `app.ts:504`) — account existence oracle + `isVerified`/`hasCompletedOnboarding` to anonymous caller. |
| N-02 | Low | Typing filter uses **global** peer, not member `conversationId` in payload (`realtimeHandlers.ts:514-537`) — cross-conversation noise, not a leak. |
| N-03 | Low | `findMembership` ignores `expiresAt`/`tokenEpoch` (`routingIdentity.ts:196-200`) → expired member lines may still write SYSTEM lines. |

## E. Test & checks this pass

- `npx tsc --noEmit` (server): **exit 0**.
- `npx oxlint server/src web/src`: **0 error**, 236 warning.
- `pnpm --filter nyx-server run test`: **739 tests, 737 passes, 0 fails, 2 skips** (97 s).
  These numbers **don't** prove REG-1/REG-2 are safe: the new tests use fake ones
  directly returns "peer" and ideally shaped view-once payload, right
  form sent by the client.
- Web vitest is not restarted (no file `web/src` changed
  since pass 1 pass 134/134 files).

## F. Recommended follow-up sequence

1. **REG-1** — two client lines (`targetRecipient: <id sendiri>` + `deleteSecret`
   if any) + one test that uses payload `Lightbox` as is.
2. **REG-2** — change evidence source from global peer to **per membership
   conversation**; for 1:1 use the latest receipt/`Message`, or write a line
   creator membership at create.
3. N-01 `requireAuth` one line.
4. N-03 `expiresAt`/`tokenEpoch` on `findMembership`.
5. F-13: run `pnpm audit --prod` before release.

## G. Which actually remains strong (rechecked, not quoted)

Session authorization (`revokeSessionFamily`), R2 backup (key derived from userId,
size/ttl locked in signature), SSRF preview (`redirect: 'manual'` + stamp
5 MB + mandatory `image/*`), stories (blocklist + atomic rate limit), blind delete
(`credentialTokenMatches` + `isOwnedObjectKey`), and the REST group gate
(token → admin → test locked code status).
