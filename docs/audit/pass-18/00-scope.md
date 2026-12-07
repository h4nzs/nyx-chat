# Pass 18 — Scope

- **Round:** 18 (follow-up open item P17).
- **Area:** (a) token refresh rotation, (b) row retention when delete R2 fails, (c) message/conversation read gate + creator membership bootstrap.
- **Viewpoint:** user-to-user attacker (UUID holder), partial failure/data loss, operational (crash during rotation).
- **Files read:** `server/src/routes/auth.ts` (rotation refresh), `server/src/routes/messages.ts`, `server/src/routes/conversations.ts`, `server/src/utils/conversationParticipants.ts`, `server/src/utils/routingIdentity.ts`, `server/src/utils/groupTokens.ts`, `server/src/utils/r2.ts`, `server/src/utils/uploadLimits.ts`, `server/tests/conversationParticipants.test.ts`, `server/tests/refreshReplay.test.ts`, `web/src/store/conversation.ts` (startConversation/createGroup), `web/src/utils/crypto.ts` (initialSession), `docs/03`, `docs/09`, `docs/12`.
- **Not read:** remaining `auth.ts`, full `web/src/store/message.ts`, E2E specs, Rust sidecar, Go `kt-query`, `marketing/` (excluded).
- **Executing:** `npx tsc --noEmit` server + web; `tsx --test tests/conversationParticipants.test.ts tests/refreshReplay.test.ts`; full server suite; oxlint; `node scripts/check-status.mjs`; full web suite (reruns in background, results in `40-fixes.md`).
- **Unproven:** E2E Playwright (requires Postgres/Redis/server/sidecar); two-tab HTTP test; Postgres crash-injection on rotation; MinIO/R2 for attachment delete path.
