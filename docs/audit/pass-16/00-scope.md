# Pass 16 — Scope

- **Putaran:** 16 (lanjutan audit repo-wide)
- **Area:** batas kepercayaan server terhadap URL pihak ketiga (link preview / image proxy) — `server/src/routes/previews.ts`, `server/src/utils/secureLinkPreview.ts`.
- **Sudut pandang:** penyerang jaringan/server (SSRF), pencuri dump (tidak relevan di area ini), kualitas/tes (guard keamanan tanpa tes).
- **Berkas yang dibaca:** `server/src/utils/secureLinkPreview.ts`, `server/src/routes/previews.ts`, `server/src/routes/uploads.ts`, `server/src/routes/backup.ts`, `server/src/routes/stories.ts`, `server/src/routes/messages.ts`, `server/src/routes/conversations.ts` (260 baris pertama), `server/src/routes/keys.ts` (bagian 560–700), `server/src/routes/reports.ts`, `server/src/routes/admin.ts` (120 baris pertama), `server/src/network/realtimeHandlers.ts` (560–1505), `server/src/network/redisBridge.ts` (guard perangkat aktif), `server/src/utils/conversationParticipants.ts`, `web/src/utils/tempId.ts`, `web/src/lib/groupSync.ts`, `web/src/lib/ktBundleProof.ts`, `web/src/components/LinkPreviewCard.tsx`, `web/src/lib/api.ts` (header instalasi), `server/tests/realtimeAuthorization.test.ts`.
- **Tidak dibaca:** `web/src/store/message.ts` (3000+ baris), seluruh `server/src/routes/auth.ts` (1924 baris, hanya bagian refresh/logout), sidecar Rust, Go KT, `marketing/` (dikecualikan).
- **Dijalankan:** `npx tsx --test tests/secureLinkPreview.test.ts`, `npx tsc --noEmit` (server), `npx oxlint` pada berkas yang diubah.
- **Belum dibuktikan:** fetch link preview nyata ke hostname dengan record AAAA `::ffff:127.0.0.1` (butuh DNS penyerang + stack jaringan); E2E UI preview; E2E UI burner setelah room dibuat lewat API (butuh server + Redis + sidecar).
