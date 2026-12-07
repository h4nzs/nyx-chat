# Pass 16 — Scope

- **Round:** 16 (continued repo-wide audit)
- **Area:** server trust limits for third party URLs (link preview / image proxy) — `server/src/routes/previews.ts`, `server/src/utils/secureLinkPreview.ts`.
- **Points of view:** network/server attacker (SSRF), dump stealer (not relevant in this area), quality/test (security guard without tests).
- **Files read:** `server/src/utils/secureLinkPreview.ts`, `server/src/routes/previews.ts`, `server/src/routes/uploads.ts`, `server/src/routes/backup.ts`, `server/src/routes/stories.ts`, `server/src/routes/messages.ts`, `server/src/routes/conversations.ts` (first 260 lines), `server/src/routes/keys.ts` (sections 560–700), `server/src/routes/reports.ts`, `server/src/routes/admin.ts` (120 first row), `server/src/network/realtimeHandlers.ts` (560–1505), `server/src/network/redisBridge.ts` (active device guard), `server/src/utils/conversationParticipants.ts`, `web/src/utils/tempId.ts`, `web/src/lib/groupSync.ts`, `web/src/lib/ktBundleProof.ts`, `web/src/components/LinkPreviewCard.tsx`, `web/src/lib/api.ts` (installation header), `server/tests/realtimeAuthorization.test.ts`.
- **Not read:** `web/src/store/message.ts` (3000+ lines), entire `server/src/routes/auth.ts` (1924 lines, only refresh/logout part), Rust sidecar, Go KT, `marketing/` (excluded).
- **Executed:** `npx tsx --test tests/secureLinkPreview.test.ts`, `npx tsc --noEmit` (server), `npx oxlint` on modified files.
- **Unproven:** fetch real preview link to hostname with AAAA record `::ffff:127.0.0.1` (requires attacker's DNS + network stack); E2E UI preview; E2E UI burner after room is created via API (requires server + Redis + sidecar).
